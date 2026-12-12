// One cell of the AI-rate columns (spec §17.4.4): a percentage once a guard has ≥ 5 checked UIRs,
// counts below that (a 1-of-1 "100 %" would read as a verdict), a dash when nothing was checked.
import { fmtPct } from '@/lib/uir-stats/format'

export const MIN_CHECKED_FOR_PERCENT = 5

export function rateCell(count: number, checked: number): string {
  if (!(checked > 0)) return '—'
  if (checked < MIN_CHECKED_FOR_PERCENT) return `${count} of ${checked}`
  return fmtPct(count, checked)
}
