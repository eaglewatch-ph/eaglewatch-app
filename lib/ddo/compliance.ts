// DDO filing compliance status, shared by the command-center dashboard and the
// missing-ddo anomaly. Pure + tz-agnostic: caller passes today's PHT date.

export type DdoStatus = 'current' | 'due' | 'overdue'

/** Day-of-month (1–31) for a `YYYY-MM-DD` date string. */
export function dayOfMonth(today: string): number {
  return Number(today.slice(8, 10))
}

/**
 * Compliance for one detachment given whether a non-voided DDO covers today.
 * - current:  a DDO covers today
 * - due:      no current DDO, still inside the grace window (day-of-month <= dueDay)
 * - overdue:  no current DDO, past the grace window (day-of-month > dueDay)
 */
export function ddoComplianceStatus(
  hasCurrentDdo: boolean,
  today: string,
  dueDay: number,
): DdoStatus {
  if (hasCurrentDdo) return 'current'
  return dayOfMonth(today) <= dueDay ? 'due' : 'overdue'
}
