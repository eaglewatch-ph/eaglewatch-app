import { THRESHOLDS } from '../thresholds'
import { addDaysPHT } from '@/lib/datetime/pht'

// Kept apart from stalled-discipline.ts (which imports the server-only admin client) so client components can import it.

/**
 * Pure helper — returns true when an IAS record has no action taken and
 * was filed longer ago than the stalled-discipline threshold (2 days by default).
 */
export function isStalled(
  filedAt: string | null,
  actionTaken: string | null,
  today: string,
): boolean {
  if (actionTaken !== null && actionTaken !== '') return false
  if (!filedAt) return false
  return filedAt.slice(0, 10) < addDaysPHT(today, -THRESHOLDS.stalledDisciplineDays)
}
