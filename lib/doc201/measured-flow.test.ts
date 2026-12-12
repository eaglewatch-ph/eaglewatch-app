import { describe, it, expect } from 'vitest'
import {
  MEASURED_FLOW_MIN_DAYS, describeRateSource, isHandRenewal, measureFlow, toFlowEvents, type FlowEvent,
} from './measured-flow'

/** n events of one kind, spread one per day from `from`. */
function days(kind: FlowEvent['kind'], from: string, n: number): FlowEvent[] {
  const out: FlowEvent[] = []
  const base = new Date(`${from}T12:00:00Z`)
  for (let i = 0; i < n; i++) {
    const d = new Date(base.getTime() + i * 86_400_000)
    out.push({ kind, day: d.toISOString().slice(0, 10) })
  }
  return out
}

describe('measureFlow', () => {
  it('counts newly_expired as inflow and renewed as clearance, separately', () => {
    const events = [...days('newly_expired', '2026-06-01', 30), ...days('renewed', '2026-06-01', 10)]
    const f = measureFlow(events)
    expect(f.inflow).toBe(30)
    expect(f.clearance).toBe(10)
    expect(f.net).toBe(20)
  })

  it('NEVER lets a caller treat net as inflow — both gross figures survive', () => {
    // This is the whole point of the module: the history table's Change row is
    // `net`, and feeding it into the planner as inflow double-counts clearance.
    const f = measureFlow([...days('newly_expired', '2026-06-01', 100), ...days('renewed', '2026-06-01', 100)])
    expect(f.net).toBe(0)
    expect(f.inflow).toBe(100)
    expect(f.clearance).toBe(100)
  })

  it('derives a weekly rate from the observed span', () => {
    // 28 days, 56 renewals → 14/week.
    const f = measureFlow([
      ...days('renewed', '2026-06-01', 28),
      ...days('renewed', '2026-06-01', 28),
    ])
    expect(f.observedDays).toBe(28)
    expect(f.clearancePerWeek).toBe(14)
  })

  it('refuses a rate from a span shorter than the biweekly import cadence', () => {
    const f = measureFlow(days('renewed', '2026-06-01', MEASURED_FLOW_MIN_DAYS - 1))
    expect(f.observedDays).toBeLessThan(MEASURED_FLOW_MIN_DAYS)
    expect(f.clearancePerWeek).toBeNull()
    expect(f.inflowPerWeek).toBeNull()
  })

  it('handles an empty ledger without dividing by zero', () => {
    const f = measureFlow([])
    expect(f).toMatchObject({
      inflow: 0, clearance: 0, net: 0, observedDays: 0,
      firstDay: null, lastDay: null, inflowPerWeek: null, clearancePerWeek: null,
    })
  })

  it('spans first to last day inclusive', () => {
    const f = measureFlow([
      { kind: 'renewed', day: '2026-06-01' },
      { kind: 'newly_expired', day: '2026-06-30' },
    ])
    expect(f.firstDay).toBe('2026-06-01')
    expect(f.lastDay).toBe('2026-06-30')
    expect(f.observedDays).toBe(30)
  })
})

describe('describeRateSource', () => {
  const flow = measureFlow([
    ...days('renewed', '2026-06-01', 28),
    ...days('newly_expired', '2026-06-01', 28),
  ])

  it('names the measured rate, its window, and the inflow beside it', () => {
    const s = describeRateSource('measured', flow, 100)
    expect(s).toContain('MEASURED')
    expect(s).toContain('7 guards a week (observed clearances, as recorded)')
    expect(s).toContain('2026-06-01')
    expect(s).toContain('guards a week newly overdue')
  })

  it('says the rate is assumed when the ledger is too short to divide', () => {
    const thin = measureFlow(days('renewed', '2026-06-01', 3))
    const s = describeRateSource('measured', thin, 100)
    expect(s).toContain('ASSUMED (100 guards a week)')
    expect(s).toContain(String(MEASURED_FLOW_MIN_DAYS))
  })

  it('says so plainly when the user chose their own figure', () => {
    expect(describeRateSource('assumed', flow, 100)).toContain('ASSUMED: 100 guards a week, your figure')
  })
})

describe('isHandRenewal (TS twin of the SQL arm in 20261104153000)', () => {
  const day = '2026-11-10'
  it('an expired doc moved into the future is a renewal', () => {
    expect(isHandRenewal('2026-10-01', '2027-11-10', day)).toBe(true)
  })
  it('old_expiry = the edit day is not (the doc was not yet expired)', () => {
    expect(isHandRenewal('2026-11-10', '2027-11-10', day)).toBe(false)
  })
  it('new_expiry = the edit day is (no longer expired that day)', () => {
    expect(isHandRenewal('2026-10-01', '2026-11-10', day)).toBe(true)
  })
  it('new_expiry before the edit day is not (still expired)', () => {
    expect(isHandRenewal('2026-09-01', '2026-11-09', day)).toBe(false)
  })
  it('Added (old null) and Cleared (new null) are not', () => {
    expect(isHandRenewal(null, '2027-11-10', day)).toBe(false)
    expect(isHandRenewal('2026-10-01', null, day)).toBe(false)
    expect(isHandRenewal(undefined, undefined, day)).toBe(false)
  })
  it('past -> past is not', () => {
    expect(isHandRenewal('2026-08-01', '2026-10-15', day)).toBe(false)
  })
  it('a pre-lapse extension (old still valid on the edit day) is not', () => {
    expect(isHandRenewal('2026-11-20', '2027-11-20', day)).toBe(false)
  })
})

describe('toFlowEvents', () => {
  const hand = { kind: 'manual_edit', old_expiry: '2026-10-01', new_expiry: '2027-11-10' }

  it('maps a qualifying manual_edit to a renewed event on its PHT day', () => {
    expect(toFlowEvents([{ ...hand, created_at: '2026-11-10T02:00:00Z' }])).toEqual([
      { kind: 'renewed', day: '2026-11-10' },
    ])
  })

  it('judges the edit on its Manila day: 17:00Z is already the next day', () => {
    // 2026-11-04T17:00Z = 2026-11-05 01:00 Manila. old_expiry 11-04 < 11-05 -> a renewal on 11-05.
    const row = { kind: 'manual_edit', old_expiry: '2026-11-04', new_expiry: '2027-11-04' }
    expect(toFlowEvents([{ ...row, created_at: '2026-11-04T17:00:00Z' }])).toEqual([
      { kind: 'renewed', day: '2026-11-05' },
    ])
    // 15:00Z = 11-04 23:00 Manila: old_expiry is the edit day itself -> not a renewal.
    expect(toFlowEvents([{ ...row, created_at: '2026-11-04T15:00:00Z' }])).toEqual([])
  })

  it('drops every other hand edit', () => {
    const at = '2026-11-10T02:00:00Z'
    expect(toFlowEvents([
      { kind: 'manual_edit', old_expiry: null, new_expiry: '2027-11-10', created_at: at },
      { kind: 'manual_edit', old_expiry: '2026-10-01', new_expiry: null, created_at: at },
      { kind: 'manual_edit', old_expiry: '2026-11-20', new_expiry: '2027-11-20', created_at: at },
      { kind: 'manual_edit', old_expiry: '2026-09-01', new_expiry: '2026-10-15', created_at: at },
      { kind: 'manual_edit', created_at: at },
    ])).toEqual([])
  })

  it('passes newly_expired and renewed through untouched and ignores new_record', () => {
    expect(toFlowEvents([
      { kind: 'newly_expired', created_at: '2026-11-10T02:00:00Z' },
      { kind: 'renewed', created_at: '2026-11-11T02:00:00Z', old_expiry: '2026-11-20', new_expiry: '2027-12-15' },
      { kind: 'new_record', created_at: '2026-11-12T02:00:00Z' },
    ])).toEqual([
      { kind: 'newly_expired', day: '2026-11-10' },
      { kind: 'renewed', day: '2026-11-11' },
    ])
  })

  it('a hand renewal adds to clearance in measureFlow', () => {
    const f = measureFlow(toFlowEvents([
      { ...hand, created_at: '2026-11-10T02:00:00Z' },
      { kind: 'renewed', created_at: '2026-11-11T02:00:00Z' },
    ]))
    expect(f.clearance).toBe(2)
    expect(f.inflow).toBe(0)
  })
})
