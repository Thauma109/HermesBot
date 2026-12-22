import { memo, useMemo, useRef } from 'react'
import { hermesStudyFileReferences } from '@shared/hermesChatImages'
import { cn } from '@/lib/cn'
import {
  formatHermesImageDirectives,
  HermesImages,
  type HermesImageScope
} from './markdownMedia'
import {
  MarkdownBlockView,
  parseMarkdownBlocksCached,
  renderInline,
  type MarkdownParseCache
} from './markdownRenderer'

export { createInlineLinkScanner } from '@shared/markdownSpans'
export { formatHermesImageDirectives }

const richMarkdownPattern = /[$\\*_`#•\-|>~\[\]]|(?:^|\n)\s*\d+\.|https?:\/\//
const mediaDirectivePattern = /(?:^|\n)\s*MEDIA:/i

export const MarkdownPreview = memo(function MarkdownPreview({ text }: { text: string }) {
  const withoutIui = text.replace(
    /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*(?:iui(?:-html)?|intelligent-ui(?:-html)?)\b[^\n]*\n[\s\S]*?(?:\n[ \t]*(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$)/gi,
    '\n[Intelligent UI]\n'
  )
  const snippet = withoutIui.slice(0, 600)
    .replace(/^[ \t]*(?:#{1,6}|>+|[-+*]|\d+[.)])[ \t]+/gm, '')
    .replace(/[ \t]*\r?\n\s*/g, ' ')
    .trim()
  return <>{renderInline(snippet, 'preview', undefined, undefined, undefined, false, true)}</>
})

export const MarkdownText = memo(function MarkdownText({
  text,
  className,
  onFileLinkClick,
  suppressWorkspaceImages,
  onLinkClick,
  hermesImages,
  assistantMessageId,
  messageScope,
  contrastBubble = false,
  intelligentUi = false,
  onSendPrompt
}: {
  text: string
  className?: string
  onFileLinkClick?: (path: string, label: string) => void
  suppressWorkspaceImages?: boolean
  onLinkClick?: (href: string, label: string) => boolean
  hermesImages?: HermesImageScope
  assistantMessageId?: string
  messageScope?: string
  contrastBubble?: boolean
  intelligentUi?: boolean
  onSendPrompt?: (prompt: string) => void
}) {
  const normalized = hermesImages && (text.includes('MEDIA:') || /media:/i.test(text))
    ? formatHermesImageDirectives(text)
    : text
  const isPlain = !richMarkdownPattern.test(normalized) && !(hermesImages && mediaDirectivePattern.test(normalized))
  const hasHermesScope = Boolean(hermesImages)
  const studySessionId = hermesImages?.sessionId
  const studyAccountId = hermesImages?.accountId
  const effectiveMessageId = assistantMessageId ?? messageScope

  const studyEligible = Boolean(effectiveMessageId && studySessionId && !studySessionId.startsWith('draft_'))
  const studyRefs = useMemo(
    () => (studyEligible && (normalized.includes('/') || normalized.includes('\\'))
      ? hermesStudyFileReferences(normalized)
      : undefined),
    [studyEligible, normalized]
  )
  const studyRefsKey = studyEligible && studyRefs?.length ? `${effectiveMessageId}\0${studyRefs.join('\0')}` : ''

  const studyReply = useMemo(() => {
    if (!studyEligible || !effectiveMessageId || !studyRefs?.length) return undefined
    return { messageId: effectiveMessageId, references: new Set(studyRefs) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studyRefsKey])

  const openFileHandler = onFileLinkClick ?? hermesImages?.onOpenFile
  const contextValue = useMemo(() => {
    if (!hasHermesScope) return undefined
    const scope: HermesImageScope = {
      accountId: studyAccountId ?? '',
      messageId: effectiveMessageId,
      ...(studySessionId ? { sessionId: studySessionId } : {}),
      ...(openFileHandler ? { onOpenFile: openFileHandler } : {})
    }
    return studyReply ? { ...scope, studyReply } : scope
  }, [hasHermesScope, studyAccountId, studySessionId, openFileHandler, studyReply, effectiveMessageId])

  const parseCacheRef = useRef<MarkdownParseCache | null>(null)
  const blocks = useMemo(() => {
    if (isPlain) return []
    const result = parseMarkdownBlocksCached(normalized, Boolean(hermesImages), studyReply, parseCacheRef.current)
    parseCacheRef.current = result.cache
    return result.blocks
  }, [isPlain, normalized, hermesImages, studyReply])

  if (isPlain) {
    return <span className={cn('whitespace-pre-wrap [overflow-wrap:anywhere]', className)}>{normalized}</span>
  }

  return (
    <div className={cn('chat-md min-w-0 [overflow-wrap:anywhere]', className)}>
      <HermesImages.Provider value={contextValue}>
        {blocks.map(block => (
          <MarkdownBlockView
            key={block.key}
            block={block}
            onFileLinkClick={onFileLinkClick}
            suppressWorkspaceImages={suppressWorkspaceImages}
            onLinkClick={onLinkClick}
            renderHermesImages={Boolean(hermesImages)}
            contrastBubble={contrastBubble}
            intelligentUi={intelligentUi}
            onSendPrompt={onSendPrompt}
          />
        ))}
      </HermesImages.Provider>
    </div>
  )
})
