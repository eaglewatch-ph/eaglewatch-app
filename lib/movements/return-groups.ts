// Pure return-date grouping for the Out-Guards dashboard card. No React /
// Supabase / next deps — unit-tested directly. Groups the tracker population
// rows by expected_return relative to a PHT "today" date string.
//
// Boundaries (all YYYY-MM-DD string comparisons — PHT dates sort
// lexicographically):
//   overdue   < today
//   today     === today
//   tomorrow  === today+1
//   thisWeek  today+2 … today+7 (inclusive — "within the next 7 days")
//   later     ≥ today+8
//   noDate    null expected_return (status-only rows + most discipline/AWOL)

import type { Row } from '@/lib/movements/types'
import { addDaysPHT } from '@/lib/datetime/pht'

export type ReturnGroups = {
  overdue: Row[]
  today: Row[]
  tomorrow: Row[]
  thisWeek: Row[]
  later: Row[]
  noDate: Row[]
}

const byName = (a: Row, b: Row) =>
  (a.guard_name ?? '').localeCompare(b.guard_name ?? '', 'en', { sensitivity: 'base' })

const byReturnThenName = (a: Row, b: Row) => {
  const d = (a.expected_return ?? '').localeCompare(b.expected_return ?? '')
  return d !== 0 ? d : byName(a, b)
}

export function groupByReturnDate(rows: Row[], today: string): ReturnGroups {
  const tomorrow = addDaysPHT(today, 1)
  const weekEnd = addDaysPHT(today, 7)
  const g: ReturnGroups = { overdue: [], today: [], tomorrow: [], thisWeek: [], later: [], noDate: [] }
  for (const r of rows) {
    const er = r.expected_return
    if (!er) g.noDate.push(r)
    else if (er < today) g.overdue.push(r)
    else if (er === today) g.today.push(r)
    else if (er === tomorrow) g.tomorrow.push(r)
    else if (er <= weekEnd) g.thisWeek.push(r)
    else g.later.push(r)
  }
  g.overdue.sort(byReturnThenName)
  g.today.sort(byReturnThenName)
  g.tomorrow.sort(byReturnThenName)
  g.thisWeek.sort(byReturnThenName)
  g.later.sort(byReturnThenName)
  g.noDate.sort(byName)
  return g
}

/** Soonest-returning rows, in display order for the card's name list. */
export function upcomingReturns(g: ReturnGroups): Row[] {
  return [...g.today, ...g.tomorrow, ...g.thisWeek, ...g.later]
}
