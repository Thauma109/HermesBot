import { cn } from '@/lib/cn'

export function CompressionGlyph({ animated = false, className }: { animated?: boolean; className?: string }) {
  return (
    <span aria-hidden="true" className={cn('compression-glyph size-4 shrink-0', animated && 'compression-glyph-motion', className)}>
      <span />
      <span />
      <span />
    </span>
  )
}
