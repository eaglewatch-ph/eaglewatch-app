import { describe, it, expect } from 'vitest'
import { buildPeriodsForYear, periodCodeFor, summarizePeriods, type DtrPerDay } from './period-summary'

// The Duty History period rollup. The case these tests exist for: `absent` is
// a real dtr_entries status (the DMC edit modal writes it, and DAR maps
// AWOL/SUSP/UI/RTB to it) that is NEITHER duty NOR rest. Before it had its own
// bucket, `daysOfDuty = daysInPeriod - daysOff` credited every absence as a
// day of duty — the same "absence absolves you" direction PR #1066 closed in
// the streak rule.

const day = (date: string, status: DtrPerDay['status']): DtrPerDay => ({ date, status })

/** PP05-2026 = Mar 1-15. */
const P5 = 'PP05-2026'
const pick = (rows: DtrPerDay[], code = P5) =>
  summarizePeriods(2026, rows, {}).find((p) => p.periodCode === code)!

describe('period codes and boundaries', () => {
  it('numbers 24 periods, first half then second half of each month', () => {
    const periods = buildPeriodsForYear(2026)
    expect(periods).toHaveLength(24)
    expect(periods[0]).toMatchObject({ periodCode: 'PP01-2026', startIso: '2026-01-01', endIso: '2026-01-15' })
    expect(periods[1]).toMatchObject({ periodCode: 'PP02-2026', startIso: '2026-01-16', endIso: '2026-01-31' })
    expect(periods[23]).toMatchObject({ periodCode: 'PP24-2026', startIso: '2026-12-16', endIso: '2026-12-31' })
  })

  it('ends February on the 28th in a common year and the 29th in a leap year', () => {
    expect(buildPeriodsForYear(2026).find((p) => p.periodCode === 'PP04-2026')!.endIso).toBe('2026-02-28')
    expect(buildPeriodsForYear(2028).find((p) => p.periodCode === 'PP04-2028')!.endIso).toBe('2028-02-29')
  })

  it('derives the period code from month + half', () => {
    expect(periodCodeFor(2026, 0, 1)).toBe('PP01-2026')
    expect(periodCodeFor(2026, 11, 2)).toBe('PP24-2026')
  })
})

describe('summarizePeriods — the three day buckets', () => {
  it('counts only days that HAVE a status, not the calendar length', () => {
    // Mar 1-15 is 15 calendar days; three of them are filed.
    const p = pick([day('2026-03-01', 'on_time'), day('2026-03-02', 'on_time'), day('2026-03-03', 'day_off')])
    expect(p.daysInPeriod).toBe(3)
  })

  it('counts on_time and undertime as duty', () => {
    const p = pick([day('2026-03-01', 'on_time'), day('2026-03-02', 'undertime')])
    expect(p).toMatchObject({ daysOfDuty: 2, daysOff: 0, daysAbsent: 0 })
  })

  it('counts day_off and leave as rest', () => {
    const p = pick([day('2026-03-01', 'day_off'), day('2026-03-02', 'leave')])
    expect(p).toMatchObject({ daysOfDuty: 0, daysOff: 2, daysAbsent: 0 })
  })

  it('counts an absent day as NEITHER duty nor rest', () => {
    // THE REGRESSION this file was written for: with `daysOfDuty =
    // daysInPeriod - daysOff`, this asserted daysOfDuty === 2.
    const p = pick([day('2026-03-01', 'on_time'), day('2026-03-02', 'absent')])
    expect(p).toMatchObject({ daysInPeriod: 2, daysOfDuty: 1, daysOff: 0, daysAbsent: 1 })
  })

  it('keeps the three buckets summing to daysInPeriod on a mixed period', () => {
    const p = pick([
      day('2026-03-01', 'on_time'), day('2026-03-02', 'undertime'),
      day('2026-03-03', 'day_off'), day('2026-03-04', 'leave'),
      day('2026-03-05', 'absent'), day('2026-03-06', 'absent'),
    ])
    expect(p).toMatchObject({ daysInPeriod: 6, daysOfDuty: 2, daysOff: 2, daysAbsent: 2 })
    expect(p.daysOfDuty + p.daysOff + p.daysAbsent).toBe(p.daysInPeriod)
  })

  it('files each day into the period its date falls in', () => {
    const rows = [day('2026-03-15', 'absent'), day('2026-03-16', 'absent')]
    expect(pick(rows, 'PP05-2026').daysAbsent).toBe(1)
    expect(pick(rows, 'PP06-2026').daysAbsent).toBe(1)
  })

  it('leaves a period with no filed days completely empty', () => {
    const p = pick([day('2026-03-01', 'on_time')], 'PP07-2026')
    expect(p).toMatchObject({ daysInPeriod: 0, daysOfDuty: 0, daysOff: 0, daysAbsent: 0, tint: 'normal' })
  })
})

describe('summarizePeriods — tint', () => {
  const rep = (n: number, status: DtrPerDay['status'], from = 1) =>
    Array.from({ length: n }, (_, i) => day(`2026-03-${String(from + i).padStart(2, '0')}`, status))

  it('tints excess above 5 days off', () => {
    expect(pick([...rep(5, 'day_off'), ...rep(5, 'on_time', 6)]).tint).toBe('normal')
    expect(pick([...rep(6, 'day_off'), ...rep(5, 'on_time', 7)]).tint).toBe('excess')
  })

  it('tints lacking below 2 days off', () => {
    expect(pick([...rep(1, 'day_off'), ...rep(10, 'on_time', 2)]).tint).toBe('lacking')
    expect(pick([...rep(2, 'day_off'), ...rep(10, 'on_time', 3)]).tint).toBe('normal')
  })

  it('counts leave toward days off for the tint', () => {
    expect(pick([...rep(6, 'leave'), ...rep(5, 'on_time', 7)]).tint).toBe('excess')
  })

  it('does not let absences trigger the Excess Day-off tint', () => {
    // Absence is not rest — 10 absent days must not read as "too much rest".
    expect(pick([...rep(10, 'absent'), ...rep(3, 'day_off', 11)]).tint).toBe('normal')
  })
})

describe('summarizePeriods — detachment resolution', () => {
  const det = (id: string, name: string, clientName: string | null = 'McDonalds') => ({ id, name, clientName })

  it('names the single detachment and exposes its id + client for the DMC link', () => {
    const [p] = summarizePeriods(2026, [day('2026-03-02', 'on_time')], { '2026-03-02': det('d1', 'Ayala East') })
      .filter((x) => x.periodCode === P5)
    expect(p).toMatchObject({ detachmentName: 'Ayala East', detachmentId: 'd1', clientName: 'McDonalds' })
  })

  it('joins the names but suppresses the link when the guard moved mid-period', () => {
    const p = summarizePeriods(2026, [day('2026-03-02', 'on_time'), day('2026-03-09', 'on_time')], {
      '2026-03-02': det('d1', 'Ayala East'),
      '2026-03-09': det('d2', 'Congressional Rd'),
    }).find((x) => x.periodCode === P5)!
    expect(p.detachmentName).toBe('Ayala East / Congressional Rd')
    expect(p.detachmentId).toBeNull()
    expect(p.clientName).toBeNull()
  })

  it('leaves the detachment null when no day in the period carries one', () => {
    const p = pick([day('2026-03-02', 'on_time')])
    expect(p.detachmentName).toBeNull()
    expect(p.detachmentId).toBeNull()
  })
})
