// Pure tenure helpers — how long a supervisor has held their role, derived
// from their Start Date. Kept dependency-free + timezone-explicit (the caller
// passes today's PHT date) so it's safe to import from both server and client
// components and trivially unit-testable.

/**
 * Whole months between a start date and `todayISO` (both "YYYY-MM-DD").
 * Returns null for a missing / unparseable date, or when the start date is
 * in the future. Anchored to noon UTC so the month boundary is stable
 * regardless of host timezone (invariant #5).
 */
export function tenureMonths(
  startISO: string | null | undefined,
  todayISO: string,
): number | null {
  if (!startISO) return null
  const start = new Date(`${startISO}T12:00:00Z`)
  const today = new Date(`${todayISO}T12:00:00Z`)
  if (Number.isNaN(start.getTime()) || Number.isNaN(today.getTime())) return null
  if (start > today) return null
  let months =
    (today.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (today.getUTCMonth() - start.getUTCMonth())
  if (today.getUTCDate() < start.getUTCDate()) months -= 1
  return Math.max(0, months)
}

/**
 * Compact tenure label: "3y 2m", "3y", "5m", or "<1m". Returns null when
 * there's no usable start date (caller renders nothing / a dash).
 */
export function formatTenure(
  startISO: string | null | undefined,
  todayISO: string,
): string | null {
  const m = tenureMonths(startISO, todayISO)
  if (m === null) return null
  const years = Math.floor(m / 12)
  const months = m % 12
  if (years > 0 && months > 0) return `${years}y ${months}m`
  if (years > 0) return `${years}y`
  if (months > 0) return `${months}m`
  return '<1m'
}
