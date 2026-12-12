/**
 * Pure relative-time formatter for the email-controls panel's "last sent" label.
 * Takes `nowMs` explicitly (no Date.now() side-effect) so it is deterministic + testable.
 * Relative output is timezone-independent; the absolute tooltip (PHT) is rendered by the caller.
 */
export function formatLastSent(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return 'Not yet sent'
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return 'Not yet sent'
  const mins = Math.floor(Math.max(0, nowMs - then) / 60000)
  if (mins < 1) return 'Just now'
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  return `${days} day${days === 1 ? '' : 's'} ago`
}
