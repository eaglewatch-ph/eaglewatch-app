// The e2e seed for the SA correction-request spec places two orphan Starts; the first one later gets an End (Start+1h) from the
// spec's correction. The spec expects exactly ONE open duty afterwards, whatever the run date. This runs the seed's real date helper
// through the real ledger, including the days that end an SA window (the 15th / last day), where the second Start used to land
// exactly 24 h BEFORE the first and re-paired into 3 open duties.
import { describe, it, expect } from 'vitest'
import { buildDutyLedger, type SoundoffInput } from '@/lib/sa-payroll/duty-ledger'
import { addDaysPHT, phtLocalToIso } from '@/lib/datetime/pht'
import { lastEndedSaWindow, saWindowOf, secondStartDay } from '@/e2e/fixtures/sa-seed-dates'

const SETTINGS = { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 }
const at = (day: string) => phtLocalToIso(`${day}T12:00`) as string
const so = (id: string, submittedAt: string, type: 'start' | 'end'): SoundoffInput =>
  ({ id, submittedAt, type, status: 'on_duty', shift: 'DS' })

describe('secondStartDay (sa-correction-requests seed)', () => {
  it.each([
    ['2026-10-31', 'window end (month end)'],
    ['2026-11-15', 'window end (15th)'],
    ['2026-11-05', 'mid-window'],
  ])('filedOn %s (%s): stays in the window and leaves exactly 1 open duty once the first Start has its End', (filedOn) => {
    const win = saWindowOf(filedOn)
    const second = secondStartDay(filedOn, win)
    expect(second >= win.start && second <= win.end).toBe(true)

    const s1 = at(filedOn)
    const e1 = new Date(Date.parse(s1) + 3600_000).toISOString()
    const ledger = buildDutyLedger({
      periodStart: win.start, periodEnd: win.end,
      soundoffs: [so('s2', at(second), 'start'), so('s1', s1, 'start'), so('e1', e1, 'end')],
      activities: [], coverups: [], settings: SETTINGS,
    })
    expect(ledger.openDuties).toHaveLength(1)
  })
})

describe('lastEndedSaWindow (sa-correction-requests seed)', () => {
  it.each([
    ['2026-11-05', '2026-10-16', '2026-10-31', 'first half: the previous month\'s second half'],
    ['2026-11-15', '2026-10-16', '2026-10-31', 'the last day of a window is still inside it'],
    ['2026-11-16', '2026-11-01', '2026-11-15', 'second half: the first half of the same month'],
    ['2026-11-30', '2026-11-01', '2026-11-15', 'month end'],
    ['2026-03-02', '2026-02-16', '2026-02-28', 'month boundary into a short February'],
    ['2028-03-01', '2028-02-16', '2028-02-29', 'leap February'],
    ['2027-01-01', '2026-12-16', '2026-12-31', 'year boundary (Jan 1)'],
    ['2027-01-15', '2026-12-16', '2026-12-31', 'year boundary (Jan 15)'],
  ])('today %s -> %s to %s (%s)', (today, start, end) => {
    expect(lastEndedSaWindow(today)).toEqual({ start, end })
  })
  it('always ended before today, and the seed Start (end - 3 days) stays inside it', () => {
    for (const today of ['2026-11-05', '2026-11-16', '2027-01-01', '2026-03-01']) {
      const win = lastEndedSaWindow(today)
      expect(win.end < today).toBe(true)
      const filedOn = addDaysPHT(win.end, -3)
      expect(filedOn >= win.start && filedOn <= win.end).toBe(true)
    }
  })
})
