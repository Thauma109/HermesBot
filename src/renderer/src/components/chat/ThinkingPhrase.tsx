import { useEffect, useState } from 'react'
import { useT } from '@/lib/i18n'
import { selectBotLastMessageMeta } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'

const thinkingPhrases = [
  'Thinking', 'Mulling it over', 'Connecting the dots', 'Untangling a thought',
  'Trying another angle', 'Piecing it together', 'Turning it over'
]
const intervalMs = 7_000

export function ThinkingPhrase({ botId, compressing = false, startedAt }: { botId: string; compressing?: boolean; startedAt?: number }) {
  const t = useT()
  if (compressing) {
    return <span>{t('正在压缩上下文')}<span className="[[data-bot-activity]_&]:hidden">{t('，完成后再追加')}</span></span>
  }
  return <RotatingThought botId={botId} startedAt={startedAt} />
}

function RotatingThought({ botId, startedAt }: { botId: string; startedAt?: number }) {
  const t = useT()
  const promptCreatedAt = useBotStore(state => selectBotLastMessageMeta(state, botId).lastUserCreatedAt)
  const [mountedAt] = useState(Date.now)
  const [now, setNow] = useState(Date.now)
  const start = startedAt ?? promptCreatedAt ?? mountedAt

  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>
    function tick() {
      const time = Date.now()
      setNow(time)
      timeout = setTimeout(tick, intervalMs - Math.max(0, time - start) % intervalMs)
    }
    tick()
    return () => clearTimeout(timeout)
  }, [start])

  const step = Math.floor(Math.max(0, now - start) / intervalMs)
  const index = (Math.floor(start) + step) % thinkingPhrases.length
  return <>
    <span aria-hidden="true">{t(thinkingPhrases[index]!)}</span>
    <span className="sr-only">{t('Thinking')}</span>
  </>
}
