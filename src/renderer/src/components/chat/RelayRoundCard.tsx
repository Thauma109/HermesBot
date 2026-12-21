import { useState } from 'react'
import { RelayRoundDialog, type RelayRound } from '@/components/hermes/RelayRoundDialog'
import { findPeerBotInGateway } from '@/lib/selectors'
import { t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

/** One line in the transcript for a bot-to-bot exchange: who talked, how many rounds. */
export function RelayRoundCard({ rounds, botId }: { rounds: RelayRound[]; botId?: string }) {
  const [open, setOpen] = useState(false)
  const peer = rounds[0]!.other
  // A sent round names the peer by profile id; the row reads better with the bot's own name.
  const other = useBotStore(state => {
    const currentBot = botId ? state.bots.find(bot => bot.id === botId) : undefined
    return findPeerBotInGateway(state.bots, currentBot, peer, state.accounts)?.name ?? peer
  })
  const notifyOnly = rounds.every(round =>
    round.direction === 'sent' && round.expectsReply === false && !round.answer && !round.failed)
  const summary = notifyOnly
    ? (rounds.length === 1 ? t('给 {other} 发了通知', { other }) : t('给 {other} 发了 {count} 条通知', { other, count: rounds.length }))
    : t('与 {other} 对话了 {count} 轮', { other, count: rounds.length })
  return (
    <div data-relay-round="" className="w-fit max-w-[min(88%,690px)]">
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-full bg-bubble px-3 py-1 text-[11px] leading-4 text-ink-muted shadow-[var(--shadow-card)] outline-none transition-shadow hover:shadow-[var(--shadow-float)] focus-visible:ring-2 focus-visible:ring-accent-600/40"
      >
        {summary}
      </button>
      <RelayRoundDialog rounds={rounds} botId={botId} open={open} onOpenChange={setOpen} />
    </div>
  )
}
