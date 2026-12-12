import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/**
 * Compose the "Last edited … by …" caption for a Document card. `at` is an ISO
 * timestamp (timestamptz); `by` is the editor's display name (already resolved
 * from a uuid) or null. The date formatter is injectable for testing — defaults
 * to the PHT-safe formatPhtDateTime so the caption never trips lint:tz / hydration.
 */
export function formatLastEdited(
  at: string | null | undefined,
  by: string | null | undefined,
  fmt: (iso: string) => string = (iso) => formatPhtDateTime(iso, 'medium'),
): string {
  if (!at) return 'Not yet edited'
  const base = `Last edited ${fmt(at)}`
  return by ? `${base} by ${by}` : base
}
