import { memo, type MutableRefObject } from 'react'
import type { HermesAvatarMotion } from '../hermes/GatewayFace'
import { cloudAvatarColor } from './matchHermesCharacter'
import type { Bot } from '@/types'
import type { ConnectionStatus, PlatformId } from '@adapters/types'
import { cn } from '@/lib/cn'
import { initials } from '@/lib/format'
import { HermesBotMark } from './HermesBotMark'
import type { FaceState } from './hermesFace'
import { StatusDot, type BotStatus } from './Status'

const BOT_SIZES = {
  xs: 'size-6 rounded-full text-xs',
  sm: 'size-7 rounded-full text-sm',
  md: 'size-9 rounded-full text-lg',
  profile: 'size-12 rounded-full text-2xl',
  lg: 'size-16 rounded-full text-[30px]',
  xl: 'size-[60px] rounded-full text-[30px]'
} as const

const BOT_PX: Record<keyof typeof BOT_SIZES, number> = {
  xs: 24,
  sm: 28,
  md: 36,
  profile: 48,
  lg: 64,
  xl: 60
}

const DOT_SIZES = {
  xs: 'size-2 ring-[1.5px]',
  sm: 'size-2 ring-[1.5px]',
  md: 'size-2.5 ring-[2px]',
  profile: 'size-3 ring-[2px]',
  lg: 'size-3.5 ring-[2.5px]',
  xl: 'size-3.5 ring-[2.5px]'
} as const

const faceState: Record<HermesAvatarMotion, FaceState> = {
  idle: 'idle', thinking: 'thinking', tool: 'working', waiting: 'blocked', responding: 'streaming', still: 'idle'
}

interface BotAvatarProps {
  hermesFace?: Bot['hermesFace']
  emoji?: string
  seed: string
  /** A local photo is shown only for accounts without a Dashboard face. */
  avatar?: string
  avatarShape?: string
  avatarColor?: string
  avatarEyeColor?: Bot['avatarEyeColor']
  platformId?: PlatformId
  size?: keyof typeof BOT_SIZES
  status?: BotStatus
  showStatusDot?: boolean
  hermesMotion?: HermesAvatarMotion
  isWorking?: boolean
  gaze?: [number, number] | null
  gazeHandlerRef?: MutableRefObject<((next: [number, number] | null) => void) | null>
  followPointer?: boolean
  pokeSignal?: number
  /** Render without a live animation loop. */
  isStatic?: boolean
  /** Ring color around the status dot; should match the background behind it. */
  ringClassName?: string
  className?: string
}

export const BotAvatar = memo(function BotAvatar({
  hermesFace,
  platformId,
  seed,
  avatar,
  avatarShape,
  avatarColor,
  avatarEyeColor,
  size = 'md',
  status,
  showStatusDot = true,
  hermesMotion,
  isWorking,
  gaze,
  gazeHandlerRef,
  followPointer,
  pokeSignal,
  isStatic,
  ringClassName = 'ring-surface',
  className
}: BotAvatarProps) {
  const inactive = status === 'offline' || status === 'error' || status === 'unconfirmed'
  const motion = inactive ? 'still' : hermesMotion ?? (status === 'attention' ? 'waiting'
    : isWorking || status === 'busy' ? 'tool' : 'idle')
  return (
    <span className={cn('relative inline-flex shrink-0 items-center justify-center', className)}>
      {!hermesFace && avatar ? (
        <img
          src={avatar}
          alt=""
          aria-hidden
          draggable={false}
          className={cn('object-cover select-none', platformId !== 'hermes' && 'ring-1 ring-line', BOT_SIZES[size])}
        />
      ) : (
        <HermesBotMark
          seed={seed}
          shape={avatarShape ?? (hermesFace ? 'blob' : undefined)}
          color={avatarColor ?? (hermesFace ? cloudAvatarColor(hermesFace) : platformId === 'hermes' ? 'black' : undefined)}
          eyes={avatarEyeColor}
          state={faceState[motion]}
          isPaused={motion === 'idle' && (platformId === 'hermes' || Boolean(hermesFace) || gaze !== undefined || Boolean(gazeHandlerRef))}
          isStatic={isStatic || motion === 'still'}
          gaze={gaze}
          gazeHandlerRef={gazeHandlerRef}
          followPointer={followPointer}
          pokeSignal={pokeSignal}
          sizePx={BOT_PX[size]}
        />
      )}
      {showStatusDot && status && status !== 'online' && (
        <StatusDot
          status={status}
          className={cn(
            'absolute -right-0.5 -bottom-0.5',
            DOT_SIZES[size],
            platformId === 'hermes' && (status === 'busy' || status === 'attention' || status === 'unread')
              ? 'hermes-status-dot ring-0'
              : ringClassName
          )}
        />
      )}
    </span>
  )
})

const ACCOUNT_SIZES = {
  xs: 'size-5 text-[9px]',
  sm: 'size-7 text-[10px]',
  md: 'size-8 text-[11px]'
} as const

interface AccountAvatarProps {
  name: string
  size?: keyof typeof ACCOUNT_SIZES
  status?: ConnectionStatus
  ringClassName?: string
  className?: string
}

export function AccountAvatar({
  name,
  size = 'sm',
  status,
  ringClassName = 'ring-surface',
  className
}: AccountAvatarProps) {
  return (
    <span className={cn('relative inline-flex shrink-0', className)}>
      <span
        aria-hidden
        className={cn(
          'grid place-items-center rounded-full bg-sunken font-semibold tracking-wide text-ink-secondary ring-1 ring-line select-none',
          ACCOUNT_SIZES[size]
        )}
      >
        {initials(name)}
      </span>
      {status && (
        <StatusDot
          status={status}
          className={cn('absolute -right-px -bottom-px size-2 ring-2', ringClassName)}
        />
      )}
    </span>
  )
}
