import type { PlatformDescriptor } from '@adapters/types'
import { cn } from '@/lib/cn'
import { platformIcon } from '@/lib/platformIcons'

interface PlatformGlyphProps {
  platform: PlatformDescriptor
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

const SIZES = {
  sm: 'size-5 rounded-md text-[10px]',
  md: 'size-9 rounded-[10px] text-sm',
  lg: 'size-14 rounded-2xl text-lg'
} as const

/** Icon tile for a platform. */
export function PlatformGlyph({ platform, size = 'sm', className }: PlatformGlyphProps) {
  const icon = platformIcon(platform.id)
  if (!icon) return null
  return (
    <img
      src={icon}
      alt=""
      aria-hidden
      draggable={false}
      className={cn('shrink-0 object-cover ring-1 ring-line', SIZES[size], className)}
    />
  )
}
