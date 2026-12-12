import type { HoursSummary } from './hours'

/** Pure: morale "perfect attendance" flag — worked at least one day this
 *  period, zero absent days, and currently on a duty streak. */
export function deriveAttendanceBadge(hours: HoursSummary, streakDays: number, absentDays: number): boolean {
  return hours.daysWorked > 0 && absentDays === 0 && streakDays > 0
}
