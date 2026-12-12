import { dayOfWeekPHT } from '@/lib/datetime/pht'
import { dayLabel } from '@/lib/sa-payroll/day-review-check'
import type { DayVisitSource } from '@/lib/sa-payroll/day-fingerprint'

const SA = '/dashboard/reports/securityassistant'

/** Link to the existing record page of one visit row (same URLs as the payroll grid, lib/sa-payroll/grid-builder.ts:327-356). */
export function recordHref(source: DayVisitSource, id: string): string {
  switch (source) {
    case 'sp_mcdo': return `${SA}/mcdonalds/inspection/${id}`
    case 'sp_ps': return `${SA}/planet-sports/inspection/${id}`
    case 'det_mcdo': return `${SA}/inspection/det/${id}`
    case 'det_ps': return `${SA}/planet-sports/inspection/det/${id}`
    case 'other_activity': return `${SA}/inspection/other/${id}`
    case 'incident': return `${SA}/critical-incident/${id}`
    case 'soundoff': return `${SA}/soundoff/${id}`
  }
}

export function dayNeighbours(days: string[], date: string): { prev: string | null; next: string | null } {
  const i = days.indexOf(date)
  return { prev: i > 0 ? days[i - 1] : null, next: i >= 0 && i < days.length - 1 ? days[i + 1] : null }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

/** "Mon, May 4": weekday (PHT calendar helper) + the date-only label. */
export function dayHeading(date: string): string {
  return `${WEEKDAYS[dayOfWeekPHT(date)]}, ${dayLabel(date)}`
}
