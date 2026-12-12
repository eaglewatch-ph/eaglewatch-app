// lib/sa-payroll/corrections/decided-period.ts
//
// Pure: which payroll period does a decision notice belong to? The SA's card deep-links `?period=<id>`; without one it opens the CURRENT
// period, which is the wrong grid when the fix was for an earlier one. The period is the one whose own dates hold the sound-off's PHT
// day; when none does (a padded-window hit only: the sound-off sits just outside the period it affects) the first affected window wins.
import { phtDateOf } from '@/lib/datetime/pht'
import { saPeriodWindowKey, type SaPeriod } from '../periods'
import { affectedWindows } from './windows'

export function periodIdForInstant(periods: SaPeriod[], instant: string): string | null {
  if (!instant || !Number.isFinite(Date.parse(instant))) return null
  const windows = affectedWindows(periods, [instant])
  if (windows.length === 0) return null
  const day = phtDateOf(instant)
  const chosen = windows.find((w) => w.startDate <= day && day <= w.endDate) ?? windows[0]
  const key = saPeriodWindowKey({ start_date: chosen.startDate, end_date: chosen.endDate })
  return periods.find((p) => saPeriodWindowKey(p) === key)?.id ?? null
}
