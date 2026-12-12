import { describe, it, expect } from 'vitest'
import { planClinicCapacity } from './capacity-plan'

const cohorts = [
  { month: '2026-08', count: 40 },
  { month: '2026-09', count: 40 },
  { month: '2026-10', count: 40 },
  { month: '2026-11', count: 40 },
  { month: '2026-12', count: 40 },
  { month: '2027-01', count: 40 },
]

describe('planClinicCapacity', () => {
  it('serves the due-month cohort before touching the backlog', () => {
    const p = planClinicCapacity(500, cohorts, 100, '2026-08-03')
    const w0 = p.weeks[0]
    expect(w0.weekStart).toBe('2026-08-03')
    expect(w0.onCohort).toBe(40)   // the whole August cohort fits in week 1
    expect(w0.onBacklog).toBe(60)  // remaining capacity goes to backlog
    expect(w0.backlogRemaining).toBe(440)
  })

  it('never spends more than the weekly capacity', () => {
    const p = planClinicCapacity(1000, cohorts, 100, '2026-08-03')
    for (const w of p.weeks) expect(w.onCohort + w.onBacklog).toBeLessThanOrEqual(100)
  })

  it('reports the week and date the backlog clears', () => {
    // 500 backlog; 40/month cohort over 6 months. Weekly 100.
    //
    // Weekly draw-down (Aug is a 5-week month by this generator: Aug 3/10/
    // 17/24/31 all fall in weekMonth "2026-08"; Sep starts at week index 5):
    //   w0 (Aug 3):  cohort 40 (all of Aug), backlog 60  -> backlogRemaining 440
    //   w1 (Aug 10): cohort 0,               backlog 100 -> backlogRemaining 340
    //   w2 (Aug 17): cohort 0,               backlog 100 -> backlogRemaining 240
    //   w3 (Aug 24): cohort 0,               backlog 100 -> backlogRemaining 140
    //   w4 (Aug 31): cohort 0,               backlog 100 -> backlogRemaining 40
    //   w5 (Sep 7):  cohort 40 (all of Sep), backlog 40  -> backlogRemaining 0
    // Backlog hits zero during the 6th week (index 5), so it clears in 6
    // weeks, confirmed as of the following week's start (index 6 = Sep 14).
    const p = planClinicCapacity(500, cohorts, 100, '2026-08-03')
    expect(p.clearsInWeeks).toBe(6)
    expect(p.clearsOn).toBe('2026-09-14')
    expect(p.summary).toBe('At 100/week, backlog clears in 6 weeks — ~Sep 14, 2026')
  })

  it('says the backlog is not moving when the cohort blocks all capacity', () => {
    // 500/month cohorts consume all 100 weekly slots every week, so backlog
    // is never touched — backlogRemaining stays at 500 throughout the run.
    const heavy = cohorts.map((c) => ({ ...c, count: 500 }))
    const p = planClinicCapacity(500, heavy, 100, '2026-08-03')
    expect(p.clearsInWeeks).toBeNull()
    expect(p.summary).toBe('At 100/week, the monthly inflow absorbs all capacity — backlog does not move')
  })

  it('produces a 26-week horizon', () => {
    expect(planClinicCapacity(500, cohorts, 100, '2026-08-03').weeks).toHaveLength(26)
  })

  it('is inert at zero or negative capacity', () => {
    const p = planClinicCapacity(500, cohorts, 0, '2026-08-03')
    expect(p.weeks.every((w) => w.onCohort === 0 && w.onBacklog === 0)).toBe(true)
    expect(p.clearsInWeeks).toBeNull()
  })

  it('carries an unfinished cohort into the next month rather than dropping it', () => {
    // 300 due in August, 100/week — August cannot absorb it in 4 weeks.
    const p = planClinicCapacity(0, [{ month: '2026-08', count: 300 }], 100, '2026-08-03')
    const served = p.weeks.reduce((n, w) => n + w.onCohort, 0)
    expect(served).toBe(300)
  })

  it('sums duplicate month entries instead of letting the last one win', () => {
    // A naive `new Map` keyed by month would keep only the count:10 entry
    // and silently drop the count:30 one. Capacity is generous (1000) so the
    // whole combined cohort fits in the first week.
    const p = planClinicCapacity(0, [
      { month: '2026-08', count: 30 },
      { month: '2026-08', count: 10 },
    ], 1000, '2026-08-03')
    expect(p.weeks[0].onCohort).toBe(40)
    expect(p.weeks[0].cohortRemaining).toBe(0)
  })

  it('serves out-of-order cohorts oldest-first regardless of input array position', () => {
    // September is listed BEFORE August in the input, but by the simulation
    // start (October) both months are already due — priority must come from
    // the month value, not array order, or September would jump the queue.
    const p = planClinicCapacity(0, [
      { month: '2026-09', count: 20 },
      { month: '2026-08', count: 20 },
    ], 20, '2026-10-05')
    expect(p.weeks[0].onCohort).toBe(20)          // August served first
    expect(p.weeks[0].cohortRemaining).toBe(20)   // September still waiting
    expect(p.weeks[1].onCohort).toBe(20)          // September served next
    expect(p.weeks[1].cohortRemaining).toBe(0)
  })

  it('reports a shrinking-but-not-cleared backlog distinctly from "not moving"', () => {
    // No cohort competing for capacity, so all 100/week goes to backlog. Over
    // 26 weeks that clears 2,600 of a 10,000 backlog — real progress, but
    // nowhere near zero within the horizon.
    const p = planClinicCapacity(10000, [], 100, '2026-08-03')
    expect(p.clearsInWeeks).toBeNull()
    expect(p.weeks[p.weeks.length - 1].backlogRemaining).toBe(7400)
    expect(p.summary).toBe('At 100/week, backlog shrinks but does not clear within 26 weeks')
  })

  it('reports a backlog fully blocked by cohort inflow as "not moving"', () => {
    const heavy = cohorts.map((c) => ({ ...c, count: 500 }))
    const p = planClinicCapacity(500, heavy, 100, '2026-08-03')
    expect(p.weeks.every((w) => w.backlogRemaining === 500)).toBe(true)
    expect(p.summary).toBe('At 100/week, the monthly inflow absorbs all capacity — backlog does not move')
  })
})
