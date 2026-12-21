import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronRight, Search } from 'lucide-react'
import type { HermesModelOption } from '@shared/ipc'
import { displayKey } from '@/components/sidebar/sidebarSources'
import { Dialog } from '@/components/ui/Dialog'
import { SwitchPill } from '@/components/ui/Controls'
import { t } from '@/lib/i18n'
import { modelKey, providerModelGroups } from './providerModelGroups'

interface ModelPickerProps {
  models: HermesModelOption[]
  label: string
  selected?: HermesModelOption
  disabled?: boolean
  title?: string
  disabledKeys?: Record<string, boolean>
  onPick?: (model: HermesModelOption) => void
  onToggle?: (model: HermesModelOption, enabled: boolean) => void
}

export function HermesModelPicker({ models, label, selected, disabled, title, disabledKeys, onPick, onToggle }: ModelPickerProps) {
  const [open, setOpen] = useState(false)
  const [provider, setProvider] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLUListElement>(null)
  const visibleModels = useMemo(() => {
    const seen = new Set<string>()
    return models.filter(model => {
      const key = modelKey(model)
      if (!model.id || seen.has(key) || (!onToggle && disabledKeys?.[key])) return false
      seen.add(key)
      return true
    })
  }, [models, disabledKeys, onToggle])
  const groups = providerModelGroups(visibleModels, 'Hermes API Server')
  const providerLabels = new Map(groups.map(group => [group.id, group.label]))
  const byProvider = groups.find(group => group.id === provider)
  const selectedKey = selected ? modelKey(selected) : ''
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  const search = displayKey(query).toLowerCase()
  const searchAll = !byProvider && Boolean(search)
  const list = visibleModels.filter(model =>
    (!byProvider || (model.provider || '') === provider) &&
    (!search || [model.id, ...(searchAll ? [model.provider, model.root, providerLabels.get(model.provider || '')] : [])]
      .some(value => value && displayKey(value).toLowerCase().includes(search))))
  const showModels = Boolean(byProvider) || searchAll
  const show = () => {
    setProvider(null)
    setQuery('')
    setOpen(true)
  }

  return (
    <>
      <button type="button" disabled={disabled} title={title} onClick={show} aria-label={label} aria-haspopup="dialog" aria-expanded={open}
        className="flex min-h-8 min-w-0 items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-2.5 py-1 text-left text-[12px] text-ink hover:bg-hover disabled:cursor-default disabled:opacity-75">
        <span className="min-w-0 truncate" title={selected?.id}>{onToggle ? label : selected?.id || (onPick && (label === '选择会话模型' || label === t('选择会话模型')) ? t('未读取会话模型') : t('选择模型'))}</span>
        {(!disabled || onToggle) && <ChevronDown size={13} className="shrink-0 text-ink-muted" aria-hidden />}
      </button>
      <Dialog open={open} onOpenChange={setOpen} title={onToggle ? t('管理可选模型') : t('选择模型')}
        onOpenAutoFocus={event => { if (input.current) { event.preventDefault(); input.current.focus() } }}
        className="w-[min(92vw,460px)]">
        <div className="space-y-2">
          {byProvider && <button type="button" onClick={() => { setProvider(null); setQuery(''); input.current?.focus() }}
            className="flex items-center gap-2 rounded-lg px-2 py-1 text-left text-[13px] [overflow-wrap:anywhere] text-ink-secondary hover:bg-hover">
            <ArrowLeft size={14} aria-hidden /> {t('供应商')} <span aria-hidden>/</span> {byProvider.label}
          </button>}
          <label className="flex items-center gap-2 rounded-xl border border-line bg-main px-3 text-ink-muted">
            <Search size={15} aria-hidden />
            <input ref={input} type="search" value={query} onChange={event => {
              if (results.current) results.current.scrollTop = 0
              setQuery(event.target.value)
            }}
              className="h-9 min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none"
              aria-label={byProvider ? t('搜索模型') : t('搜索模型或供应商')} placeholder={byProvider ? t('搜索模型') : t('搜索模型或供应商')} />
          </label>
          <ul ref={results} key={provider ?? 'providers'} className="max-h-[min(44vh,335px)] overflow-y-auto rounded-xl border border-line bg-main p-1">
            {showModels ? list.map(model => {
              const key = modelKey(model)
              // API Server models may have an individual root but no provider.
              const source = model.provider ? providerLabels.get(model.provider) : model.root || providerLabels.get('')
              const name = <span className="min-w-0 break-all text-[13px]">
                {model.id}{searchAll && <small className="block text-ink-muted">{source}</small>}
              </span>
              return <li key={key}>
                {onToggle ? <div className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 hover:bg-hover">
                  {name}
                  <SwitchPill size="sm" checked={!disabledKeys?.[key]} aria-label={t('启用 {model} · {source}', { model: model.id, source: source ?? '' })}
                    onCheckedChange={enabled => onToggle(model, enabled)} />
                </div> : <button type="button" onClick={() => { onPick?.(model); setOpen(false) }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-hover">
                  {name}
                  {key === selectedKey && <Check size={15} className="shrink-0 text-accent-600" aria-label={t('当前模型')} />}
                </button>}
              </li>
            }) : groups.map(group =>
              <li key={group.id}>
                <button type="button" onClick={() => { setProvider(group.id); setQuery(''); input.current?.focus() }}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-hover">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{group.label}</span>
                  <span className="flex items-center gap-2 text-[11px] text-ink-muted">{group.options.length}<ChevronRight size={14} aria-hidden /></span>
                </button>
              </li>)}
            {(showModels ? !list.length : !groups.length) &&
              <li className="px-2.5 py-3 text-[13px] text-ink-secondary">{byProvider || search ? t('没有匹配结果') : t('没有已启用的模型')}</li>}
          </ul>
        </div>
      </Dialog>
    </>
  )
}
