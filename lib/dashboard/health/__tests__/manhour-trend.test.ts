// lib/dashboard/health/__tests__/manhour-trend.test.ts
import { describe, it, expect } from 'vitest'
import { buildManhourTrend } from '../cards/manhour-trend'

const row = (period_start: string, billed: number, actual: number, temporary = 0) =>
  ({ period_start, billed_hours: billed, actual_hours: actual, temporary_hours: temporary })

describe('buildManhourTrend', () => {
  it('aggregates detachment rows per bucket and orders by period_start', () => {
    const data = buildManhourTrend([
      row('2026-06-01', 100, 90), row('2026-06-01', 50, 60),
      row('2026-05-16', 120, 110),
    ], '2026-06-10')
    expect(data.points.map(p => p.key)).toEqual(['2026-05-H2', '2026-06-H1'])
    expect(data.points[1]).toMatchObject({ billed: 150, actual: 150 })
  })
  it('trims leading buckets with zero actuals (pre-DTR era) but keeps interior zeros', () => {
    const data = buildManhourTrend([
      row('2026-02-16', 500, 0), row('2026-03-01', 500, 0),
      row('2026-03-16', 500, 400), row('2026-04-01', 500, 0),
      row('2026-04-16', 500, 450),
    ], '2026-06-10')
    expect(data.points.map(p => p.key)).toEqual(['2026-03-H2', '2026-04-H1', '2026-04-H2'])
  })
  it('computes currentDeltaHrs from the latest bucket (actual − billed, 1dp)', () => {
    const data = buildManhourTrend([row('2026-06-01', 100.25, 90)], '2026-06-10')
    expect(data.currentDeltaHrs).toBe(-10.3)
    expect(data.currentLabel).toBe('Jun 1–15')
  })
  it('builds short labels', () => {
    const data = buildManhourTrend([row('2026-05-16', 1, 1)], '2026-06-10')
    expect(data.points[0].label).toBe('May 16–EOM')
  })
  it('empty input → empty points, null headline, not unavailable', () => {
    const data = buildManhourTrend([], '2026-06-10')
    expect(data.points).toEqual([])
    expect(data.currentDeltaHrs).toBeNull()
    expect(data.unavailable).toBeUndefined()
  })
  it('all-zero actuals → keeps only the last bucket and nulls the headline', () => {
    const data = buildManhourTrend([
      row('2026-05-16', 500, 0), row('2026-06-01', 600, 0),
    ], '2026-06-10')
    expect(data.points.map(p => p.key)).toEqual(['2026-06-H1'])
    expect(data.currentDeltaHrs).toBeNull()
    expect(data.currentLabel).toBe('Jun 1–15')
  })

  it('rows without temporary_hours (pre-migration / pre-cron) treat it as 0', () => {
    const data = buildManhourTrend([
      { period_start: '2026-06-01', billed_hours: 100, actual_hours: 90 }, // no temporary_hours field at all
    ], '2026-06-10')
    expect(data.points[0]).toMatchObject({ billed: 100, actual: 90, temporary: 0 })
    expect(data.currentDeltaHrs).toBe(-10)
    expect(data.currentTemporaryHrs).toBe(0)
  })

  it('an approved augmentation cancels the deviation headline without moving billed', () => {
    // +36 hrs temporary (augmentation) exactly matches the 36 hrs the actuals
    // run over billed — currentDeltaHrs should read 0, not +36.
    const data = buildManhourTrend([row('2026-06-01', 100, 136, 36)], '2026-06-10')
    expect(data.points[0]).toMatchObject({ billed: 100, actual: 136, temporary: 36 })
    expect(data.currentDeltaHrs).toBe(0)
    expect(data.currentTemporaryHrs).toBe(36)
  })

  it('a temporary reduction widens (not narrows) the deviation the same way it would authorize less', () => {
    const data = buildManhourTrend([row('2026-06-01', 100, 100, -20)], '2026-06-10')
    // actual(100) - (billed(100) + temporary(-20)) = +20
    expect(data.currentDeltaHrs).toBe(20)
    expect(data.currentTemporaryHrs).toBe(-20)
  })

  it('aggregates temporary_hours across detachments per bucket like billed/actual', () => {
    const data = buildManhourTrend([
      row('2026-06-01', 100, 90, 10), row('2026-06-01', 50, 60, -5),
    ], '2026-06-10')
    expect(data.points[0]).toMatchObject({ billed: 150, actual: 150, temporary: 5 })
  })
})
