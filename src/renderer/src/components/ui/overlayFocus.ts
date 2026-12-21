// Radix restores focus only after the exit animation. At that point the
// overlay has unmounted, so an active control already owns the next input.
export function keepNewFocus(event: Event): boolean {
  if (!document.activeElement || document.activeElement === document.body) return false
  event.preventDefault()
  return true
}
