import { useMemo, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { recoverableLocalMessages } from '@/store/delivery'
import type { Bot, ChatMessage } from '@/types'
import { composerScope, draftPreview, draftRevision, subscribeDraftPersistence, temporaryDraftScopes } from './composerDrafts'

function SavedPrompt({ row, source }: { row: ChatMessage; source: string }) {
  const [confirm, setConfirm] = useState(false)
  const { copy, copied, copyFailed } = useClipboardFeedback(row.id)
  return <li className="space-y-2 py-3 text-[13px]">
    <p className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">{row.text}</p>
    {!!row.attachments?.length && <p className="text-ink-secondary [overflow-wrap:anywhere]">
      {t('需重新添加附件：{names}', { names: row.attachments.map(item => item.name).join(t('、')) })}
    </p>}
    <div className="flex items-center justify-end gap-2">
      {confirm ? <>
        <Button size="sm" onClick={() => setConfirm(false)}>{t('保留')}</Button>
        <Button size="sm" variant="danger-confirm" onClick={() =>
          useBotStore.getState().dismissUnassignedFailure(row.botId, row.accountId, row.id, source)
        }>{t('确认移除本地副本')}</Button>
      </> : <>
        <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>{t('移除')}</Button>
        {row.text && <Button size="sm" onClick={() => void copy(row.text)}>{copied ? t('已复制') : t('复制原文')}</Button>}
      </>}
    </div>
    {copyFailed && <p role="alert" className="text-status-error">{t('复制失败，请选择原文手动复制。')}</p>}
  </li>
}

export function LocalMessageRecovery({ bot, blocked, onRestored }: {
  bot: Bot
  blocked: boolean
  onRestored: () => void
}) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<string>()
  const saved = useBotStore(state => state.inactiveFailedMessages)
  const rows = useMemo(() => recoverableLocalMessages(saved, bot), [saved, bot.id, bot.activeAccountId, bot.activeSessionId])
  const revision = useSyncExternalStore(subscribeDraftPersistence, draftRevision)
  const drafts = useMemo(() => temporaryDraftScopes(bot).map((value, index) => ({
    value, label: t('草稿 {index} · {preview}', { index: index + 1, preview: draftPreview(value) })
  })), [revision, bot.id, bot.activeAccountId, bot.activeSessionId])
  const source = drafts.find(item => item.value === selected)?.value ?? drafts[0]?.value
  if (!rows.length && !source) return null
  return <div className="mb-2 space-y-1 px-2 text-xs text-ink-secondary">
    {source && <div className="flex flex-wrap items-center justify-between gap-2">
      <span role="status">{blocked ? t('有 {count} 份临时草稿，输入框空闲后可恢复。', { count: drafts.length }) : t('有 {count} 份临时草稿。', { count: drafts.length })}</span>
      {drafts.length > 1 && <Select size="xs" className="max-w-64 flex-1 basis-32" aria-label={t('选择临时草稿')}
        value={source} options={drafts} onValueChange={setSelected} side="top" />}
      <Button size="sm" disabled={blocked} onClick={() => {
        if (useBotStore.getState().restoreUnassignedDraft(bot.id, composerScope(bot), source)) onRestored()
      }}>{t('恢复到当前对话')}</Button>
    </div>}
    {rows.length > 0 && <>
      <button type="button" className="underline" onClick={() => setOpen(true)}>
        {t('查看 {count} 条未分配会话的本地消息', { count: rows.length })}
      </button>
      <Dialog open={open} onOpenChange={setOpen} title={t('本地保留的消息')} showDescription
        description={t('发送时还没有正式会话编号。请先核对送达情况，再复制到目标对话。')}>
        <ul className="divide-y divide-line">
          {rows.map(({ key, row }) => <SavedPrompt key={JSON.stringify([key, row.id])} row={row} source={key} />)}
        </ul>
      </Dialog>
    </>}
  </div>
}
