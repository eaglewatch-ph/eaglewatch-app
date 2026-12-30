// One month of the 7th-Day Duty monthly summary with the month before it. The page and the Excel download both read through this, so they cannot
// disagree about the month shown or what it is compared with. Server-only, NOT 'use server', and it gates nothing: the caller gates the viewer.
import 'server-only'
import { addMonthsPHT } from '@/lib/datetime/pht'
import { loadSevenDayStatus } from './load'
import { loadSevenDaySummary } from './summary-load'
import { summaryMonths, type PreviousMonth, type SummaryCase } from './summary'
import type { SevenDayClientKind, SevenDayLoadResult } from './types'

export type SevenDaySummaryMonth = {
  /** The months on offer, newest first. */
  months: string[]
  /** False when the feature's floor date could not be read: `months` is then only the current one, so a month asked for cannot be checked. */
  monthsKnown: boolean
  /** The month read: the one asked for when it is offered, else the current one. */
  month: string
  currentMonth: string
  floor: string | null
  summary: SevenDayLoadResult<SummaryCase[]>
  previous: PreviousMonth
}

export async function loadSevenDaySummaryMonth(clientKind: SevenDayClientKind, requested: string | undefined, today: string): Promise<SevenDaySummaryMonth> {
  // The months on offer start at the feature's floor date.
  const switchRead = await loadSevenDayStatus()
  const floor = 'error' in switchRead ? null : switchRead.data.floor
  const months = summaryMonths(floor, today)
  const month = requested && months.includes(requested) ? requested : months[0]
  const read = { months, monthsKnown: !('error' in switchRead), month, currentMonth: today.slice(0, 7), floor }
  if ('error' in switchRead) return { ...read, summary: switchRead, previous: { state: 'none' } }

  const before = addMonthsPHT(`${month}-01`, -1).slice(0, 7)
  const [summary, earlier] = await Promise.all([
    loadSevenDaySummary(clientKind, month),
    months.includes(before) ? loadSevenDaySummary(clientKind, before) : null,
  ])
  const previous: PreviousMonth = !earlier ? { state: 'none' }
    : 'error' in earlier ? { state: 'failed', month: before }
      : { state: 'loaded', month: before, cases: earlier.data }
  return { ...read, summary, previous }
}
