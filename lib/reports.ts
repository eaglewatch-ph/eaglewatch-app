import type { PayrollBatch } from '@/types/master-lists'

/**
 * Returns the payroll batch whose day-of-month window contains the given date,
 * or null if no batch matches. Handles windows that wrap around month boundaries
 * (e.g. start_day=15, end_day=29 within a month; or start_day=29, end_day=3
 * wrapping into the next month).
 */
export function findActiveBatch(batches: PayrollBatch[], date: Date): PayrollBatch | null {
  const day = date.getDate()
  return (
    batches.find((b) => {
      if (!b.active) return false
      if (b.start_day <= b.end_day) {
        // Same-month window (e.g. 1-15)
        return day >= b.start_day && day <= b.end_day
      }
      // Wrapped window (e.g. 29 - 3 of next month) — day is in window if >= start OR <= end
      return day >= b.start_day || day <= b.end_day
    }) ?? null
  )
}
