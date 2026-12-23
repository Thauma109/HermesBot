import { ThinkingPhrase } from './ThinkingPhrase'
import type { Bot } from '@/types'

export function TypingIndicator({ bot, label, startedAt }: { bot: Bot; label?: string; startedAt?: number }) {
  return (
    <div className="flex flex-col gap-1.5" role="status" aria-atomic="true" data-chat-activity>
      <div className="flex animate-fade-in cursor-default items-center gap-2.5 select-none">
        <div className="flex h-8 items-center gap-2 text-ink-secondary">
          <span className="text-[13px] font-medium text-ink-secondary motion-safe:shimmer-text">
            {label === 'Thinking' ? <ThinkingPhrase botId={bot.id} startedAt={startedAt} /> : label}
          </span>
        </div>
      </div>
    </div>
  )
}
