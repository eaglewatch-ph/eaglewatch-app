import { describe, expect, it } from 'vitest'
import { measureClinicFlow, shapeClinicEpisodes, weeklyClearances, CLINIC_PLANNER_SCOPE } from './clinic-planner'
import { describeRateSource, MEASURED_FLOW_MIN_DAYS } from './measured-flow'

// The reconstruction (staggered renewals, same-day dedupe, batch import day, no record of Chest PA, scope, backlog parity
// against a SQL distinct-guard count) is proven in SQL: supabase/tests/doc201_clinic_planner.test.sql. This file covers the shaping.

describe('shapeClinicEpisodes', () => {
  it('backlog = the overdue bucket; cohorts zero-filled over the horizon, in order', () => {
    const r = shapeClinicEpisodes(
      [{ month: 'overdue', guards: 12 }, { month: '2026-12', guards: 4 }, { month: '2026-11', guards: 3 }],
      '2026-11-09', 4,
    )
    expect(r.backlog).toBe(12)
    expect(r.cohorts).toEqual([
      { month: '2026-11', count: 3 }, { month: '2026-12', count: 4 },
      { month: '2027-01', count: 0 }, { month: '2027-02', count: 0 },
    ])
  })

  it('an empty result is a zero backlog, not a failure', () => {
    expect(shapeClinicEpisodes([], '2026-11-09', 2)).toEqual({
      backlog: 0, cohorts: [{ month: '2026-11', count: 0 }, { month: '2026-12', count: 0 }],
    })
  })

  it('ignores a month outside the horizon (defensive; the RPC horizon matches)', () => {
    const r = shapeClinicEpisodes([{ month: '2031-01', guards: 9 }], '2026-11-09', 2)
    expect(r.cohorts.every((c) => c.count === 0)).toBe(true)
    expect(r.backlog).toBe(0)
  })
})

describe('weeklyClearances', () => {
  it('buckets full 7-day weeks ending today, oldest first', () => {
    const w = weeklyClearances(
      [{ day: '2026-11-09', clearances: 5, inflow: 0 }, { day: '2026-11-03', clearances: 2, inflow: 0 },
       { day: '2026-11-02', clearances: 7, inflow: 0 }],
      '2026-10-20', '2026-11-09',
    )
    // today 11-09: week 11-03..11-09, then 10-27..11-02, then 10-20..10-26
    expect(w).toEqual([
      { weekStart: '2026-10-20', clearances: 0 },
      { weekStart: '2026-10-27', clearances: 7 },
      { weekStart: '2026-11-03', clearances: 7 },
    ])
  })

  it('leaves a leading partial week out of the trend', () => {
    const w = weeklyClearances([], '2026-10-25', '2026-11-09')
    expect(w.map((x) => x.weekStart)).toEqual(['2026-10-27', '2026-11-03'])
  })
})

describe('measureClinicFlow', () => {
  const days = [
    { day: '2026-09-01', clearances: 10, inflow: 4 },
    { day: '2026-09-15', clearances: 20, inflow: 6 },
    { day: '2026-10-05', clearances: 10, inflow: 0 },
  ]

  it('divides guard clearances over the observed window, in guards a week', () => {
    // 2026-08-11 .. 2026-11-09 = 91 days; 40 clearances -> 40/91*7 = 3.08 -> 3.1
    const f = measureClinicFlow(days, '2026-08-11', '2026-11-09')
    expect(f.clearance).toBe(40)
    expect(f.inflow).toBe(10)
    expect(f.net).toBe(-30)
    expect(f.observedDays).toBe(91)
    expect(f.clearancePerWeek).toBe(3.1)
    expect(f.inflowPerWeek).toBe(0.8)
    expect(f.firstDay).toBe('2026-08-11')
    expect(f.lastDay).toBe('2026-11-09')
  })

  it('uses the ledger start, not the 90-day window, when the ledger is younger', () => {
    // 28 days from 2026-10-13: only the 10-05 row is outside it
    const f = measureClinicFlow(days, '2026-10-13', '2026-11-09')
    expect(f.observedDays).toBe(28)
    expect(f.clearance).toBe(0)
  })

  it('reports no weekly rate under the biweekly-import minimum', () => {
    const f = measureClinicFlow(days, '2026-11-01', '2026-11-09')
    expect(f.observedDays).toBeLessThan(MEASURED_FLOW_MIN_DAYS)
    expect(f.clearancePerWeek).toBeNull()
    expect(f.inflowPerWeek).toBeNull()
  })

  it('no ledger at all: zeroes and no rate, never a divide by zero', () => {
    const f = measureClinicFlow(days, null, '2026-11-09')
    expect(f).toMatchObject({ clearance: 0, inflow: 0, observedDays: 0, clearancePerWeek: null, weekly: [] })
  })

  it('carries the weekly trend for the sparkline', () => {
    const f = measureClinicFlow(days, '2026-08-11', '2026-11-09')
    expect(f.weekly!.length).toBe(13)
    expect(f.weekly!.reduce((n, w) => n + w.clearances, 0)).toBe(40)
  })
})

describe('panel copy', () => {
  it('states the scope and unit verbatim', () => {
    expect(CLINIC_PLANNER_SCOPE).toBe('APE + Chest PA, one visit per guard')
  })

  it('labels the rate "observed clearances, as recorded" and says guards a week', () => {
    const f = measureClinicFlow([{ day: '2026-09-01', clearances: 13, inflow: 0 }], '2026-08-11', '2026-11-09')
    const s = describeRateSource('measured', f, 100)
    expect(s).toContain('observed clearances, as recorded')
    expect(s).toContain('guards a week')
    expect(s).not.toContain('documents')
  })
})
