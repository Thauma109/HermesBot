import { cn } from '@/lib/cn'

export interface SwitchPillProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  'aria-label'?: string
  size?: 'sm' | 'md'
  className?: string
}

/**
 * Tactile spring-animated toggle switch (Grok Bot Sand style).
 */
export function SwitchPill({
  checked,
  onCheckedChange,
  disabled = false,
  'aria-label': ariaLabel,
  size = 'md',
  className
}: SwitchPillProps) {
  const sm = size === 'sm'
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'no-drag press relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-colors duration-150 outline-none',
        'disabled:pointer-events-none disabled:opacity-40',
        sm ? 'h-[20px] w-[32px] p-[2px]' : 'h-[22px] w-[38px] p-[2px]',
        checked
          ? 'bg-[var(--switch-on,var(--color-status-online))]'
          : 'bg-ink/20 shadow-[inset_0_0_0_1px_var(--switch-outline,transparent)] hover:bg-ink/26',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'pointer-events-none block rounded-full shadow-soft transition-transform duration-[260ms] ease-spring-tap',
          checked ? 'bg-[var(--switch-knob-on,#fff)]' : 'bg-white',
          sm ? 'size-4' : 'size-[18px]',
          checked ? (sm ? 'translate-x-[12px]' : 'translate-x-[16px]') : 'translate-x-0'
        )}
      />
    </button>
  )
}
