import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUp, Download, FilePenLine, FileText, Folder, FolderPlus, Home, TextCursorInput, Trash2 } from 'lucide-react'
import type { HermesWorkspaceEntry, HermesWorkspaceListing, HermesWorkspaceMode, HermesWorkspaceTextFile } from '@shared/ipc'
import { EmptyLine, Section } from '@/components/info/Section'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { formatBytes } from '@/lib/format'
import { localizeText, t } from '@/lib/i18n'
import { downloadHermesWorkspaceFile } from '@/services/hermesChatFile'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { GatewayFormDialog, gatewayField } from './HermesGatewayFormDialog'
import { gatewayError, gatewayRpc, useScopedGatewayQuery } from './hermesGatewayData'

import { editWorkspaceText, textareaText } from './workspaceTextDraft'

const locations = [
  { value: 'fs', label: 'Bot 工作目录' },
  { value: 'managed', label: '网关托管文件' }
] as const

const RICH_OR_BINARY_EXT_RE =
  /\.(?:md|markdown|html|htm|ipynb|csv|tsv|pdf|svg|png|jpe?g|gif|webp|avif|bmp|mp3|mp4|wav|ogg|oga|m4a|aac|flac|mov|m4v|webm|mkv|avi|docx|doc|xlsx|xls|pptx|ppt|zip|tar|gz|7z|rar)$/i

const EDITABLE_RICH_TEXT_EXT_RE = /\.(?:md|markdown|html|htm|ipynb|csv|tsv|svg)$/i

function openRichWorkspacePreview(accountId: string, entry: HermesWorkspaceEntry, mode: HermesWorkspaceMode) {
  useBotStore.getState().setActiveDocument({
    accountId,
    title: entry.name,
    path: entry.path,
    size: entry.size,
    platformId: 'hermes',
    workspaceMode: mode
  })
}

function WorkspaceEditor({ accountId, entry, mode, onClose }: {
  accountId: string
  entry: HermesWorkspaceEntry
  mode: HermesWorkspaceMode
  onClose: () => void
}) {
  const read = useCallback(() => gatewayRpc<HermesWorkspaceTextFile>({
    accountId, op: 'readWorkspaceFile', mode, path: entry.path
  }), [accountId, mode, entry.path])
  const query = useScopedGatewayQuery(accountId, read)
  return query.data
    ? <WorkspaceTextEditor accountId={accountId} entry={entry} mode={mode} initial={query.data} onClose={onClose} />
    : <Dialog open title={entry.name} onOpenChange={open => { if (!open) onClose() }}>
      {query.error ? <div className="space-y-3">
        <p role="alert" className="text-sm text-status-error-ink">{localizeText(query.error)}</p>
        <Button size="sm" onClick={query.refresh}>{t('重新读取')}</Button>
      </div> : <EmptyLine>{t('正在读取文件…')}</EmptyLine>}
    </Dialog>
}

function WorkspaceTextEditor({ accountId, entry, mode, initial, onClose }: {
  accountId: string
  entry: HermesWorkspaceEntry
  mode: HermesWorkspaceMode
  initial: HermesWorkspaceTextFile
  onClose: () => void
}) {
  const [file, setFile] = useState(initial)
  const [draft, setDraft] = useState(initial.text)
  const [busy, setBusy] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [feedback, setFeedback] = useState<{ error?: string; saved?: boolean }>()
  const inFlight = useRef(false)
  const downloadingRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const dirty = draft !== file.text
  const readOnly = file.truncated || file.binary || file.text.includes('\ufffd')
  const close = () => {
    if (inFlight.current) return
    if (dirty) setDiscard(true)
    else onClose()
  }
  const downloadFile = async () => {
    if (downloadingRef.current || downloading) return
    downloadingRef.current = true
    setDownloading(true)
    setFeedback(undefined)
    try {
      await downloadHermesWorkspaceFile(accountId, file.path, mode)
    } catch (error) {
      if (mountedRef.current) setFeedback({ error: gatewayError(error) })
    } finally {
      downloadingRef.current = false
      if (mountedRef.current) setDownloading(false)
    }
  }
  const save = async () => {
    if (readOnly || !dirty || inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFeedback(undefined)
    try {
      const confirmed = await gatewayRpc<HermesWorkspaceTextFile>({ accountId, mode, path: entry.path,
        op: 'writeWorkspaceFile', content: draft, expected: { path: file.path, text: file.text } })
      setFile(confirmed)
      setFeedback({ saved: true })
    } catch (error) {
      setFeedback({ error: gatewayError(error) })
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return <Dialog open title={entry.name} className="w-[min(92vw,780px)]" onOpenChange={open => { if (!open) close() }}
    footer={discard ? <>
      <Button onClick={() => setDiscard(false)}>{t('继续编辑')}</Button>
      <Button variant="danger" onClick={onClose}>{t('放弃修改')}</Button>
    </> : <>
      <Button onClick={close} disabled={busy}>{t('关闭文件')}</Button>
      <Button variant="secondary" disabled={downloading || busy} onClick={() => void downloadFile()}>
        <Download className="size-3.5" /> {downloading ? t('下载中…') : t('下载文件')}
      </Button>
      {!readOnly && <Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}>
        {busy ? t('正在保存…') : t('保存文件')}
      </Button>}
    </>}>
    <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-ink-secondary">
      <span title={file.path} className="min-w-0 break-all font-mono">{file.path}</span>
      <span className="tabular-nums">{formatBytes(file.byteSize)}</span>
    </div>
    {file.binary ? (
      <div className="flex flex-col items-center gap-3 rounded-xl border border-line bg-sunken/40 p-6 text-center">
        <p className="text-sm text-ink-secondary">{t('此文件为二进制格式，无法作为纯文本编辑。')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => {
            onClose()
            openRichWorkspacePreview(accountId, entry, mode)
          }}>{t('在阅读器中打开')}</Button>
          <Button size="sm" variant="primary" disabled={downloading} onClick={() => void downloadFile()}>
            <Download className="size-3.5" /> {downloading ? t('下载中…') : t('下载文件')}
          </Button>
        </div>
      </div>
    ) : <>
      {(file.truncated || file.text.includes('\ufffd')) && <p className="mb-2 text-xs text-ink-secondary">
        {file.truncated ? t('预览内容可能不完整，当前为只读预览。可下载文件核对。') : t('文件包含无法确认的字符编码，当前为只读预览。')}
      </p>}
      <textarea aria-label={t('文件内容')} value={textareaText(draft)} readOnly={readOnly || busy || discard} spellCheck={false} wrap="off"
        onChange={event => {
          const { value, selectionEnd } = event.currentTarget
          setDraft(previous => editWorkspaceText(previous, value, selectionEnd))
          setFeedback(undefined)
        }}
        className="block h-[min(48vh,430px)] w-full resize-y rounded-xl border border-line bg-sunken p-3 font-mono text-[13px] leading-6 text-ink outline-none" />
    </>}
    {discard && <p role="alert" className="mt-2 text-xs text-ink-secondary">{t('这份文件还有未保存的修改。')}</p>}
    {feedback?.error && <p role="alert" className="mt-2 text-xs text-status-error-ink">{localizeText(feedback.error)}</p>}
    {feedback?.saved && <p role="status" className="mt-2 text-xs text-ink-secondary">{t('文件已保存并读回确认。')}</p>}
  </Dialog>
}

// Make edge spaces visible in the list and confirmation without changing the RPC path.
function displayWorkspacePath(path: string) {
  return path.replace(/(^|\/)( +)|( +)(?=\/|$)/g, spaces => spaces.replaceAll(' ', '␠'))
}

function joinWorkspaceChildPath(basePath: string | undefined, childName: string): string {
  const cleanChild = childName.trim()
  const base = (basePath ?? '').replace(/\/+$/, '')
  if (!base || base === '.') return cleanChild
  return `${base}/${cleanChild}`
}

function WorkspaceFiles({ accountId }: { accountId: string }) {
  const [mode, setMode] = useState<HermesWorkspaceMode>('fs')
  const [path, setPath] = useState<string>()
  const [file, setFile] = useState<HermesWorkspaceEntry>()
  const [downloadingPath, setDownloadingPath] = useState<string>()
  const [downloadError, setDownloadError] = useState<string>()
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [mkdirName, setMkdirName] = useState('')
  const [renameTarget, setRenameTarget] = useState<HermesWorkspaceEntry>()
  const [renameValue, setRenameValue] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<HermesWorkspaceEntry>()
  const [deleteRecursive, setDeleteRecursive] = useState(false)
  const mountedRef = useRef(true)
  const downloadGenRef = useRef(0)
  const downloadingRef = useRef(false)
  const read = useCallback(() => gatewayRpc<HermesWorkspaceListing>({
    accountId, op: 'listWorkspaceFiles', mode, path
  }), [accountId, mode, path])
  const listing = useScopedGatewayQuery(accountId, read)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      downloadGenRef.current += 1
    }
  }, [])

  useEffect(() => {
    downloadGenRef.current += 1
    downloadingRef.current = false
    setDownloadingPath(undefined)
    setDownloadError(undefined)
  }, [accountId, listing.loginVersion])

  const entries = listing.data?.entries.filter(entry => entry.path).toSorted((a, b) =>
    Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name, undefined, { numeric: true })) ?? []
  const parent = listing.data?.parent
  const currentDirPath = listing.data?.path || path

  const handleRowDownload = async (entry: HermesWorkspaceEntry) => {
    if (downloadingRef.current || downloadingPath) return
    const gen = ++downloadGenRef.current
    const targetAccount = accountId
    const versionAtStart = listing.loginVersion
    const targetMode = mode
    downloadingRef.current = true
    setDownloadingPath(entry.path)
    setDownloadError(undefined)
    try {
      await downloadHermesWorkspaceFile(targetAccount, entry.path, targetMode)
    } catch (error) {
      if (
        mountedRef.current &&
        downloadGenRef.current === gen &&
        hermesLoginVersion(targetAccount) === versionAtStart
      ) {
        setDownloadError(gatewayError(error))
      }
    } finally {
      if (downloadGenRef.current === gen) {
        downloadingRef.current = false
        if (mountedRef.current && hermesLoginVersion(targetAccount) === versionAtStart) {
          setDownloadingPath(undefined)
        }
      }
    }
  }

  return <div className="space-y-2">
    <div className="flex items-center gap-1">
      <Select aria-label={t('文件位置')} size="xs" value={mode}
        options={locations.map(loc => ({ value: loc.value, label: t(loc.label) }))} onValueChange={next => {
        downloadGenRef.current += 1
        downloadingRef.current = false
        setMode(next)
        setPath(undefined)
        setDownloadingPath(undefined)
        setDownloadError(undefined)
        setFile(undefined)
        setRenameTarget(undefined)
        setDeleteTarget(undefined)
        setMkdirOpen(false)
      }} />
      <IconButton size="sm" label={t('返回起始目录')} disabled={path === undefined} onClick={() => setPath(undefined)}><Home /></IconButton>
      <IconButton size="sm" label={t('上一级目录')} disabled={!parent} onClick={() => setPath(parent === '.' ? undefined : parent || undefined)}><ArrowUp /></IconButton>
      {mode === 'managed' && (
        <IconButton size="sm" label={t('新建文件夹')} onClick={() => { setMkdirName(''); setMkdirOpen(true) }}>
          <FolderPlus />
        </IconButton>
      )}
      <RefreshButton loading={listing.loading} onClick={listing.refresh} />
    </div>
    {currentDirPath && <p className="truncate font-mono text-[11px] text-ink-secondary"
      title={currentDirPath}>{displayWorkspacePath(currentDirPath)}</p>}
    {listing.error && <p role="alert" className="text-xs text-status-error-ink">{localizeText(listing.error)}</p>}
    {downloadError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(downloadError)}</p>}
    {listing.loading && <EmptyLine>{t('正在读取目录…')}</EmptyLine>}
    {listing.data && !entries.length && <EmptyLine>{t('此目录没有可见文件。')}</EmptyLine>}
    {!!entries.length && <ul className="max-h-64 divide-y divide-line overflow-auto rounded-lg border border-line">
      {entries.map(entry => {
        const isRichOrBinary = !entry.isDirectory && RICH_OR_BINARY_EXT_RE.test(entry.name)
        const isEditableRich = !entry.isDirectory && EDITABLE_RICH_TEXT_EXT_RE.test(entry.name)
        return <li key={entry.path} className="flex items-center gap-1 pr-1 hover:bg-hover">
          <button type="button" title={entry.name} className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs"
            onClick={() => {
              if (entry.isDirectory) setPath(entry.path)
              else if (isRichOrBinary) openRichWorkspacePreview(accountId, entry, mode)
              else setFile(entry)
            }}>
            {entry.isDirectory ? <Folder className="size-3.5 shrink-0 text-ink-muted" /> : <FileText className="size-3.5 shrink-0 text-ink-muted" />}
            <span className="min-w-0 flex-1 truncate">{displayWorkspacePath(entry.name)}</span>
            {!entry.isDirectory && entry.size !== undefined && <span className="shrink-0 text-[10px] tabular-nums text-ink-muted">{formatBytes(entry.size)}</span>}
          </button>
          {!entry.isDirectory && isEditableRich && (
            <IconButton size="sm" label={t('编辑 {name}', { name: entry.name })} onClick={() => setFile(entry)}>
              <FilePenLine />
            </IconButton>
          )}
          {mode === 'fs' && (
            <IconButton
              size="sm"
              label={t('重命名 {name}', { name: entry.name })}
              onClick={() => { setRenameTarget(entry); setRenameValue(entry.name) }}
            >
              <TextCursorInput />
            </IconButton>
          )}
          {mode === 'managed' && (
            <IconButton
              size="sm"
              label={t('删除 {name}', { name: entry.name })}
              onClick={() => { setDeleteTarget(entry); setDeleteRecursive(false) }}
            >
              <Trash2 />
            </IconButton>
          )}
          {!entry.isDirectory && (
            <IconButton
              size="sm"
              label={t('下载 {name}', { name: entry.name })}
              disabled={Boolean(downloadingPath)}
              onClick={() => void handleRowDownload(entry)}
            >
              <Download />
            </IconButton>
          )}
        </li>
      })}
    </ul>}
    {mkdirOpen && (
      <GatewayFormDialog
        title={t('新建文件夹')}
        scope={currentDirPath && displayWorkspacePath(currentDirPath)}
        label={t('创建文件夹')}
        disabled={!mkdirName.trim() || /[\/\\]/.test(mkdirName.trim())}
        onClose={() => setMkdirOpen(false)}
        submit={async () => {
          await gatewayRpc({
            accountId,
            op: 'createWorkspaceDir',
            mode,
            path: joinWorkspaceChildPath(currentDirPath, mkdirName)
          })
          listing.refresh()
        }}
      >
        <label className="grid gap-1.5">
          <span>{t('文件夹名称')}</span>
          <input
            aria-label={t('文件夹名称')}
            className={gatewayField}
            value={mkdirName}
            placeholder={t('例如 notes')}
            onChange={event => setMkdirName(event.target.value)}
            required
          />
        </label>
      </GatewayFormDialog>
    )}
    {renameTarget && (
      <GatewayFormDialog
        title={t('重命名')}
        scope={displayWorkspacePath(renameTarget.path)}
        label={t('确认重命名')}
        disabled={!renameValue.trim() || renameValue.trim() === renameTarget.name || /[\/\\]/.test(renameValue.trim())}
        onClose={() => setRenameTarget(undefined)}
        submit={async () => {
          await gatewayRpc({
            accountId,
            op: 'renameWorkspacePath',
            mode,
            path: renameTarget.path,
            name: renameValue.trim()
          })
          listing.refresh()
        }}
      >
        <label className="grid gap-1.5">
          <span>{t('新名称')}</span>
          <input
            aria-label={t('新名称')}
            className={gatewayField}
            value={renameValue}
            onChange={event => setRenameValue(event.target.value)}
            required
          />
        </label>
      </GatewayFormDialog>
    )}
    {deleteTarget && (
      <GatewayFormDialog
        title={deleteTarget.isDirectory ? t('删除文件夹') : t('删除文件')}
        scope={displayWorkspacePath(deleteTarget.path)}
        label={t('确认删除')}
        danger
        onClose={() => setDeleteTarget(undefined)}
        submit={async () => {
          await gatewayRpc({
            accountId,
            op: 'deleteWorkspaceFile',
            mode,
            path: deleteTarget.path,
            recursive: deleteTarget.isDirectory && deleteRecursive
          })
          listing.refresh()
        }}
      >
        <p>{t('删除「{name}」后将无法恢复，确认继续吗？', { name: displayWorkspacePath(deleteTarget.name) })}</p>
        {deleteTarget.isDirectory && (
          <label className="flex items-center gap-2 text-xs text-ink">
            <input
              type="checkbox"
              checked={deleteRecursive}
              onChange={event => setDeleteRecursive(event.target.checked)}
            />
            {t('递归删除非空目录内的全部内容')}
          </label>
        )}
      </GatewayFormDialog>
    )}
    {file && <WorkspaceEditor key={`${mode}:${file.path}`} accountId={accountId} mode={mode} entry={file} onClose={() => {
      setFile(undefined)
      listing.refresh()
    }} />}
  </div>
}

export function HermesWorkspaceSection({ accountId }: { accountId: string }) {
  return <Section title={t('工作区文件')}><WorkspaceFiles accountId={accountId} /></Section>
}
