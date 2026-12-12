// Synthetic fixture shared by headlines.test.ts and the OverviewTab golden test, so the builder and the
// tiles are compared on the very same data. Not a test file itself.
import type { ImportStateRow, StatRow } from '../types'

export const PERIOD = { from: '2026-10-20', to: '2026-10-29', prevFrom: '2026-10-10', prevTo: '2026-10-19' }
export const CUR_DAYS = Array.from({ length: 10 }, (_, i) => `2026-10-${String(20 + i).padStart(2, '0')}`)
export const PREV_DAYS = Array.from({ length: 10 }, (_, i) => `2026-10-${String(10 + i).padStart(2, '0')}`)

export const app = (day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow =>
  ({ day, metric_key, dim, value, source: 'app', ...(estimated ? { estimated } : {}) })

export const importState = (day: string, awaiting: boolean): ImportStateRow => ({
  day, awaiting, run_day: awaiting ? null : '2026-10-27', window_start: null, batch_events: null, batch_returns: null,
})
/** State rows for prevFrom→to (what the server loads); the listed days await. */
export const stateFor = (awaitingDays: string[]): ImportStateRow[] =>
  [...PREV_DAYS, ...CUR_DAYS].map((d) => importState(d, awaitingDays.includes(d)))

/** Stock lines on every day, resigned 1/day (+ one 4th AWOL on 22 Oct), movements in 2/day (21 Oct: 0.5 of it
 *  estimated) and out 1/day in the period, 1 in / 1 out per day in the previous period. */
export function goldenRows(): StatRow[] {
  const rows: StatRow[] = []
  PREV_DAYS.forEach((d, i) => {
    rows.push(
      app(d, 'guard_balance', 'active_workforce', 1780 + i),
      app(d, 'temporary_out', 'total', 35),
      app(d, 'lacking_relievers_4_1', 'total', 15),
      app(d, 'resigned', 'total', 1), app(d, 'movement_in', 'total', 1), app(d, 'movement_out', 'total', 1),
    )
  })
  CUR_DAYS.forEach((d, i) => {
    rows.push(
      app(d, 'guard_balance', 'active_workforce', 1790 + i),
      app(d, 'guard_balance', 'idof_deployed', 1700),
      app(d, 'guard_balance', 'idof_authorized', 1750),
      app(d, 'temporary_out', 'total', 40),
      app(d, 'lacking_relievers_4_1', 'total', 12),
      app(d, 'lacking_relievers_6_1', 'total', 8),
      app(d, 'resigned', 'total', 1),
      app(d, 'movement_in', 'total', 2, d === '2026-10-21' ? 0.5 : 0),
      app(d, 'movement_out', 'total', 1),
    )
  })
  rows.push(app('2026-10-22', 'awol_notice', '4th', 1))
  return rows
}
