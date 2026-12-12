import type { DmcPeriodType } from './types'
import { eachDayPHT } from '@/lib/datetime/pht'

const SUFFIX: Record<DmcPeriodType, string> = {
  payroll: 'P',
  billing: 'B',
  beyond_12h: '12',
}

/** Human-readable document code: `{period_code}-{P|B|12}`. Display/path only. */
export function documentCode(periodCode: string, type: DmcPeriodType): string {
  return `${periodCode}-${SUFFIX[type]}`
}

/** Inclusive list of 'YYYY-MM-DD' dates between start and end (noon-UTC walk, PHT-safe). */
export function datesInRange(start: string, end: string): string[] {
  return eachDayPHT(start, end)
}
