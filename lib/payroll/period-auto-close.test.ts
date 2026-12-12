import { describe, it, expect } from 'vitest'
import {
  selectDuePeriods,
  parseGraceDaysSetting,
  parseBatchGraceInput,
  type OpenPeriodRow,
  type BatchGraceRow,
} from './period-auto-close'

const period = (over: Partial<OpenPeriodRow> = {}): OpenPeriodRow => ({
  id: 'p1', status: 'open', end_date: '2026-11-06', batch_id: 'b1', ...over,
})
const batch = (days: number | null, id = 'b1'): BatchGraceRow => ({ id, period_close_grace_days: days })

describe('selectDuePeriods', () => {
  it('an open period past its grace days stays open: the rule returns it as due', () => {
    // end 6 Nov + 5 grace days: still open through 11 Nov, due on the 12 Nov run.
    expect(selectDuePeriods([period()], [batch(null)], 5, '2026-11-12'))
      .toEqual([{ id: 'p1', end_date: '2026-11-06', batch_id: 'b1', graceDays: 5, batchGraceOverride: null }])
  })

  it('the last grace day is not yet due (closes the day after)', () => {
    expect(selectDuePeriods([period()], [batch(null)], 5, '2026-11-11')).toEqual([])
    expect(selectDuePeriods([period()], [batch(null)], 5, '2026-11-06')).toEqual([])
  })

  it('0 grace days closes the day after the period ends', () => {
    expect(selectDuePeriods([period()], [batch(0)], 5, '2026-11-06')).toEqual([])
    expect(selectDuePeriods([period()], [batch(0)], 5, '2026-11-07')).toHaveLength(1)
  })

  it("the batch's override beats the Settings default, in both directions", () => {
    // Override 2 closes on 9 Nov though the default (5) would wait; override 10 holds past 12 Nov.
    expect(selectDuePeriods([period()], [batch(2)], 5, '2026-11-09')).toHaveLength(1)
    expect(selectDuePeriods([period()], [batch(10)], 5, '2026-11-12')).toEqual([])
    expect(selectDuePeriods([period()], [batch(2)], 5, '2026-11-09')[0].graceDays).toBe(2)
  })

  it('a NULL override, a period with no batch and an unknown batch all use the Settings default', () => {
    const rows = [
      period({ id: 'a', batch_id: 'b1' }),
      period({ id: 'b', batch_id: null }),
      period({ id: 'c', batch_id: 'gone' }),
    ]
    const due = selectDuePeriods(rows, [batch(null)], 3, '2026-11-10')
    expect(due.map((d) => [d.id, d.graceDays])).toEqual([['a', 3], ['b', 3], ['c', 3]])
    expect(selectDuePeriods(rows, [batch(null)], 3, '2026-11-09')).toEqual([])
  })

  it('an out-of-range override is ignored (default applies), never trusted', () => {
    expect(selectDuePeriods([period()], [batch(-1)], 5, '2026-11-12')[0].graceDays).toBe(5)
    expect(selectDuePeriods([period()], [batch(61)], 5, '2026-11-12')[0].graceDays).toBe(5)
  })

  it('a period that is already closed is never returned', () => {
    expect(selectDuePeriods([period({ status: 'closed' })], [batch(null)], 5, '2027-01-01')).toEqual([])
  })

  it('crosses month and year ends correctly', () => {
    const p = period({ end_date: '2026-12-29' })
    expect(selectDuePeriods([p], [batch(5)], 5, '2027-01-03')).toEqual([])
    expect(selectDuePeriods([p], [batch(5)], 5, '2027-01-04')).toHaveLength(1)
  })
})

describe("grace-days parsing", () => {
  it("a missing, empty or invalid Settings value is the documented default (5), a valid whole day is kept", () => {
    for (const bad of [undefined, null, "", "  ", "abc", "2.5", "-1", "61"]) expect(parseGraceDaysSetting(bad)).toBe(5)
    expect(parseGraceDaysSetting("0")).toBe(0)
    expect(parseGraceDaysSetting(" 60 ")).toBe(60)
  })

  it("the batch input: blank = NULL (Settings default); a non-whole or out-of-range number is rejected, not clamped", () => {
    expect(parseBatchGraceInput(null)).toEqual({ ok: true, value: null })
    expect(parseBatchGraceInput("  ")).toEqual({ ok: true, value: null })
    expect(parseBatchGraceInput("0")).toEqual({ ok: true, value: 0 })
    expect(parseBatchGraceInput("60")).toEqual({ ok: true, value: 60 })
    for (const bad of ["61", "-1", "2.5", "abc", "1e1"]) expect(parseBatchGraceInput(bad)).toEqual({ ok: false })
  })
})
