import type { SVGProps } from 'react'
import { cn } from '@/lib/cn'

export type ArkGlyphProps = SVGProps<SVGSVGElement> & {
  active?: boolean
}

/**
 * Fluid Peer Handoff Curve
 */
export function ArkHandoffCurveSvg({ className, ...props }: ArkGlyphProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className={cn('size-3.5 shrink-0', className)}
      {...props}
    >
      <path
        d="M3 10.5C3 7.4 5.2 5.5 8.6 5.5H12.5M12.5 5.5L9.8 3M12.5 5.5L9.8 8"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Layered Project Stack Mark
 */
export function ArkProjectStackSvg({ className, ...props }: ArkGlyphProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      <path
        d="M5.2 4.2H14.8C15.8 4.2 16.6 5 16.6 6"
        stroke="currentColor"
        strokeOpacity="0.45"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
      <rect
        x="3.2"
        y="6.7"
        width="13.6"
        height="9.6"
        rx="3"
        fill="currentColor"
        fillOpacity="0.13"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M7 11.5H13"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </svg>
  )
}

/**
 * Compose Fresh Thread Mark
 */
export function ArkComposeNewSvg({ className, ...props }: ArkGlyphProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      <path
        d="M10.8 3.6H6.8C4.81 3.6 3.2 5.21 3.2 7.2V12.8C3.2 14.79 4.81 16.4 6.8 16.4H12.8C14.79 16.4 16.4 14.79 16.4 12.8V9.2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M14.6 3.1V7.5M12.4 5.3H16.8"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
    </svg>
  )
}

/**
 * Inspector / Sidebar Drawer Pill Frame
 */
export function ArkDrawerToggleSvg({
  className,
  side = 'right',
  active,
  ...props
}: ArkGlyphProps & { side?: 'left' | 'right' }) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      <rect
        x="2.8"
        y="3.6"
        width="14.4"
        height="12.8"
        rx="3.6"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <rect
        x={side === 'right' ? 11.7 : 4.7}
        y="5.6"
        width="3.6"
        height="8.8"
        rx="1.5"
        fill="currentColor"
        fillOpacity={active ? 0.85 : 0.28}
      />
    </svg>
  )
}

/**
 * Side Chat Split-Pane Thread Mark
 */
export function ArkSideChatSvg({ className, active, ...props }: ArkGlyphProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      <rect
        x="2.8"
        y="3.6"
        width="14.4"
        height="12.8"
        rx="3.4"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M10.2 3.8V16.2"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M10.8 4.4H14C15.4 4.4 16.4 5.4 16.4 6.8V13.2C16.4 14.6 15.4 15.6 14 15.6H10.8V4.4Z"
        fill="currentColor"
        fillOpacity={active ? 0.22 : 0.08}
      />
      <path
        d="M12.3 8.1H14.9M12.3 11.1H14.1"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

/**
 * Export / Share Sheet Mark
 */
export function ArkExportDocSvg({ className, ...props }: ArkGlyphProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      <path
        d="M10 3.3V11.8M10 3.3L7.1 6.2M10 3.3L12.9 6.2"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4.2 11.4V13.6C4.2 15.15 5.45 16.4 7 16.4H13C14.55 16.4 15.8 15.15 15.8 13.6V11.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

/**
 * Keychain Security Shield Mark
 */
export function ArkShieldVaultSvg({ className, ...props }: ArkGlyphProps) {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      <path
        d="M10 2.7L15.7 4.85C16.25 5.06 16.6 5.58 16.6 6.17V9.85C16.6 13.55 13.86 16.42 10 17.5C6.14 16.42 3.4 13.55 3.4 9.85V6.17C3.4 5.58 3.75 5.06 4.3 4.85L10 2.7Z"
        fill="currentColor"
        fillOpacity="0.13"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <circle cx="10" cy="9.4" r="1.35" fill="currentColor" />
      <path
        d="M10 10.75V12.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}
