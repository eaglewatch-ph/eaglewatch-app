import { addDaysPHT, monthBoundsPHT } from '@/lib/datetime/pht'

// Pure date helpers for sa-correction-requests-seed.ts (no I/O, so Vitest can cover them: e2e/ itself is excluded from the unit run).

export type SaWindow = { start: string; end: string }

/** The bi-monthly SA window (1st-15th or 16th-end of month) that contains a PHT date. Date strings only, no clock arithmetic. */
export function saWindowOf(date: string): SaWindow {
  const ym = date.slice(0, 7)
  if (Number(date.slice(8, 10)) < 16) return { start: `${ym}-01`, end: `${ym}-15` }
  return { start: `${ym}-16`, end: addDaysPHT(monthBoundsPHT(ym).to, -1) }
}

/**
 * The most recent SA window that has fully ended before `today` (the window before the one `today` is in). The SA themself can only
 * submit from a period's last day (submitOpensOn), so a spec that presses Submit as the SA must seed into a window that is over.
 */
export function lastEndedSaWindow(today: string): SaWindow {
  return saWindowOf(addDaysPHT(saWindowOf(today).start, -1))
}

/**
 * The PHT day of the seed's SECOND orphan Start (both Starts at noon), inside the SAME window as the first. The spec's correction adds an
 * End to the FIRST Start at Start+1h; the ledger pairs a Start with a later End only within 24 h, and a Start less than 24 h after
 * another is a "two starts" case. So the second Start must be at least 25 h from the first, never 24 h before it: the day AFTER when
 * that is still in the window, else (the first Start is on the window's last day) two days BEFORE (always inside: windows are >= 15 days).
 */
export function secondStartDay(filedOn: string, win: SaWindow): string {
  const nextDay = addDaysPHT(filedOn, 1)
  return nextDay <= win.end ? nextDay : addDaysPHT(filedOn, -2)
}
