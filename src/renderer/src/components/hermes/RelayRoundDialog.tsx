import { BotAvatar } from '@/components/ui/Avatar'
import { Dialog } from '@/components/ui/Dialog'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { findPeerBotInGateway } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { isRelayRoundAwaitingReply, pendingRelayRound, RELAY_WAIT_TTL_MS } from '@/store/hermesRelayWork'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'

export type RelayRound = NonNullable<ChatMessage['relayRound']>

function sameRelayRound(a: RelayRound | undefined, b: RelayRound): boolean {
  return Boolean(
    a && (a === b || (
      a.direction === b.direction &&
      a.other === b.other &&
      a.at === b.at &&
      a.question === b.question
    ))
  )
}

/** Lines a relay carries for the receiving bot, not for the reader. */
const PLUMBING_LINE = /^(?:Constraints|Reply needed|Reply format|Do not|不要|必须[:：])[:：]/i

function splitQuestion(question: string): { body: string; plumbing: string } {
  const body: string[] = []
  const plumbing: string[] = []
  for (const line of question.split('\n')) {
    (PLUMBING_LINE.test(line.trim()) ? plumbing : body).push(line)
  }
  return { body: body.join('\n').trim(), plumbing: plumbing.join('\n').trim() }
}

function stamp(at: number, locale: Locale) {
  return new Date(at).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function Face({ bot, className }: { bot: Bot | undefined; className?: string }) {
  return bot
    ? <BotAvatar emoji={bot.emoji} seed={bot.id} hermesFace={bot.hermesFace} avatar={bot.avatar}
        avatarShape={bot.avatarShape} avatarColor={bot.avatarColor} avatarEyeColor={bot.avatarEyeColor} platformId={bot.platformId}
        size="xs" isStatic className={className} />
    : <span aria-hidden className={cn('size-6 shrink-0 rounded-full bg-sunken', className)} />
}

function FaceStack({ bot, name }: { bot: Bot | undefined; name: string }) {
  return (
    <span className="flex w-11 flex-col items-center">
      <Face bot={bot} />
      <span className="w-full truncate text-center text-[10px] leading-3 text-ink-secondary">{name}</span>
    </span>
  )
}

/** Full transcript of one bot-to-bot exchange; opened from the sidebar, not from the chat. */
export function RelayRoundDialog({ rounds, botId, open, onOpenChange }: {
  rounds: RelayRound[]
  botId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const locale = usePrefsStore.getState().locale
  const first = rounds[0]!
  const me = useBotStore(state => open && botId ? state.bots.find(bot => bot.id === botId) : undefined)
  const other = useBotStore(state => {
    if (!open) return undefined
    const currentBot = botId ? state.bots.find(bot => bot.id === botId) : undefined
    return findPeerBotInGateway(state.bots, currentBot, first.other, state.accounts)
  })
  const relayClockTick = useHermesSessionActivity(state => open ? state.relayClockTick : 0)
  const hasBotMessages = useBotStore(state => Boolean(open && botId && state.messages[botId]?.length))
  const activePending = useBotStore(state => {
    void relayClockTick
    return open && botId ? pendingRelayRound(state.messages[botId]) : undefined
  })
  const sent = first.direction === 'sent'
  const asker = sent ? me : other
  const answerer = sent ? other : me
  const askerName = (sent ? me?.name : other?.name) ?? first.other
  const answererName = (sent ? other?.name : me?.name) ?? t('我')
  const now = Date.now()
  const isWaitingRound = (round: RelayRound) => hasBotMessages
    ? sameRelayRound(activePending, round)
    : isRelayRoundAwaitingReply(round) && now - round.at <= RELAY_WAIT_TTL_MS
  const answered = rounds.filter(round => Boolean(round.answer)).length
  const waiting = rounds.filter(isWaitingRound).length
  const allFailed = rounds.every(round => Boolean(round.failed) && !round.answer)
  const notifyOnly = rounds.every(round =>
    round.direction === 'sent' && round.expectsReply === false && !round.answer && !round.failed)
  const statusLabel = waiting > 0
    ? (answered ? t('{answered}/{total} 已回答', { answered, total: rounds.length }) : t('等待对方回答'))
    : answered === rounds.length
      ? t('已回答')
      : allFailed
        ? t('发送失败')
        : notifyOnly
          ? t('已通知')
          : answered > 0
            ? t('{answered}/{total} 已回答', { answered, total: rounds.length })
            : rounds.some(round => round.settled)
              ? t('已结束')
              : t('未收到回复')

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t('{asker} 给 {answerer} 发信息', { asker: askerName, answerer: answererName })} className="w-[min(94vw,640px)]">
      <div className="sticky top-0 z-10 mb-4 flex items-start gap-2 bg-main pb-2 text-[11px] leading-4 text-ink-muted">
        <span className="flex items-start gap-1.5">
          <FaceStack bot={asker} name={askerName} />
          <span aria-hidden className="pt-1.5">→</span>
          <FaceStack bot={answerer} name={answererName} />
        </span>
        <span className="ml-1 pt-0.5">{stamp(first.at, locale)}</span>
        {rounds.length > 1 && <span className="pt-0.5">{t('· {count} 轮', { count: rounds.length })}</span>}
        <span className={cn('ml-auto flex items-center gap-1 pt-0.5', waiting > 0 ? 'text-accent-700' : undefined)}>
          {waiting > 0 && <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-accent-600" />}
          {statusLabel}
        </span>
      </div>

      <div className="space-y-5">
        {rounds.map((round, index) => {
          const { body, plumbing } = splitQuestion(round.question)
          const roundNotifyOnly = round.direction === 'sent' && round.expectsReply === false && !round.answer && !round.failed
          const roundWaiting = isWaitingRound(round)
          return (
            <section key={`${round.at}-${index}`} className={cn(index > 0 && 'border-t border-line/60 pt-5')}>
              {rounds.length > 1 && (
                <div className="mb-2 text-[11px] leading-4 text-ink-muted">{t('第 {index} 轮 · {time}', { index: index + 1, time: stamp(round.at, locale) })}</div>
              )}
              <div className="mb-1.5 flex items-start gap-2">
                <FaceStack bot={asker} name={askerName} />
                <span className="pt-0.5 text-[12px] leading-4 text-ink-muted">{roundNotifyOnly ? t('发') : t('问')}</span>
                {rounds.length > 1 && (
                  <span className="ml-auto pt-0.5 text-[11px] leading-4 tabular-nums text-ink-muted">{stamp(round.at, locale)}</span>
                )}
              </div>
              <div className="rounded-xl border border-line/70 bg-sunken/50 px-3 py-2 text-[13.5px] leading-[22px] text-ink-secondary">
                <MarkdownText text={body} />
              </div>
              {plumbing && (
                <div className="mt-1.5 whitespace-pre-wrap px-1 text-[11px] leading-4 text-ink-muted/85">{plumbing}</div>
              )}
              {round.answer ? (
                <>
                  <div className="mt-4 mb-1.5 flex items-start gap-2">
                    <FaceStack bot={answerer} name={answererName} />
                    <span className="pt-0.5 text-[12px] leading-4 text-ink-muted">{t('答')}</span>
                  </div>
                  <div className="text-[13.5px] leading-[22px] text-ink"><MarkdownText text={round.answer} /></div>
                </>
              ) : round.failed ? (
                <div className="mt-3 text-[12.5px] leading-5 text-ink-muted">
                  {round.status ? t('发送失败 · {status}', { status: localizeText(round.status) }) : t('发送失败')}
                </div>
              ) : roundNotifyOnly ? (
                <div className="mt-3 text-[12.5px] leading-5 text-ink-muted">
                  {round.status ? t('单向通知，无需回复 · {status}', { status: localizeText(round.status) }) : t('单向通知，无需回复')}
                </div>
              ) : roundWaiting ? (
                <>
                  <div className="mt-4 mb-1.5 flex items-start gap-2">
                    <FaceStack bot={answerer} name={answererName} />
                    <span className="pt-0.5 text-[12px] leading-4 text-ink-muted">{t('答')}</span>
                  </div>
                  <div className="text-[13px] leading-5 text-ink-muted">{t('还没有回来')}</div>
                </>
              ) : (
                <div className="mt-3 text-[12.5px] leading-5 text-ink-muted">
                  {round.settled && round.status ? localizeText(round.status) : round.settled ? t('对方未回复') : t('未收到回复')}
                </div>
              )}
            </section>
          )
        })}
      </div>
    </Dialog>
  )
}
