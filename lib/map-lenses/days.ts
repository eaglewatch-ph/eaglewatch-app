// lib/map-lenses/days.ts
// Whole-day gap between a YYYY-MM-DD effective date and a YYYY-MM-DD "today".
// Both anchored at noon UTC so DST/zone never shifts the day (CLAUDE.md #5).
export function daysInStatus(effectiveDate: string | null, todayISO: string): number | null {
  if (!effectiveDate) return null
  const a = Date.parse(effectiveDate + 'T12:00:00Z')
  const b = Date.parse(todayISO + 'T12:00:00Z')
  if (Number.isNaN(a) || Number.isNaN(b)) return null
  return Math.max(0, Math.round((b - a) / 86_400_000))
}
