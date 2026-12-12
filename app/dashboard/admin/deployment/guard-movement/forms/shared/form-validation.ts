// Date-range helpers used across leave forms.

export function daysInclusive(start: string, end: string): number {
  if (!start || !end) return 0
  const a = new Date(start + 'T00:00:00Z').getTime()
  const b = new Date(end + 'T00:00:00Z').getTime()
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return 0
  return Math.floor((b - a) / 86_400_000) + 1
}

export const PATERNITY_LEAVE_MAX_DAYS = 7
export const MATERNITY_LEAVE_MAX_DAYS = 105

export function exceedsCap(start: string, end: string, capDays: number): boolean {
  return daysInclusive(start, end) > capDays
}

export function endBeforeStart(start: string, end: string): boolean {
  if (!start || !end) return false
  return new Date(end + 'T00:00:00Z').getTime() < new Date(start + 'T00:00:00Z').getTime()
}
