// lib/experience/format.ts
// Client-safe date-only formatting shared by the experience surfaces
// (prior-employment editor, profile card, Experience page).

/** "1,234.5" — one-decimal experience-years readout (charts, captions). */
export function fmtYears(n: number): string {
  return n.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
}

/**
 * Render an ISO date-only string (YYYY-MM-DD) as e.g. "Jan 5, 2024".
 * Anchored at noon UTC so the calendar day is identical whether the code
 * runs in PHT or UTC (server/client hydration-safe — no tz drift).
 */
export function fmtDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
  })
}

/**
 * Humanize a day-count into a rough "how far away" readout for a guard's
 * next service milestone (e.g. "in about 8 months"). Deliberately coarse —
 * this is a recognition surface, not a countdown clock — so it steps
 * days -> months -> years rather than showing exact day counts once the
 * distance grows.
 */
export function humanizeDaysAway(days: number): string {
  if (days <= 0) return 'today'
  if (days === 1) return 'in 1 day'
  if (days < 60) return `in ${days} days`
  const months = Math.round(days / 30.44)
  if (months < 12) return `in about ${months} month${months === 1 ? '' : 's'}`
  const years = Math.max(1, Math.round(days / 365.25))
  return `in about ${years} year${years === 1 ? '' : 's'}`
}
