// lib/manhour/__tests__/period-snapshot-pure.test.ts
import { describe, it, expect } from 'vitest'
import { planTemporaryBackfill, computeBilledHours, computeTemporaryHours, computeTemporaryHoursByShift, pickTargetBuckets, type BilledIdofRow } from '../period-snapshot-pure'

const baseRow: BilledIdofRow = {
  request_type: 'increase',
  start_date: '2026-01-01',
  end_date: null,
  hours_per_day: 12,
  sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1,
  thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
  sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0,
  thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
}

describe('computeBilledHours', () => {
  it('1 DS guard × 12h over a 15-day H1 bucket = 180', () => {
    expect(computeBilledHours([baseRow], '2026-06-01', '2026-06-15')).toBe(180)
  })
  it('decrease rows subtract; clamped at 0 per shift per date', () => {
    const dec: BilledIdofRow = { ...baseRow, request_type: 'decrease', sun_ds_count: 2, mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: 2 }
    expect(computeBilledHours([baseRow, dec], '2026-06-01', '2026-06-15')).toBe(0)
  })
  it('respects IDOF date ranges', () => {
    const scoped = { ...baseRow, start_date: '2026-06-10', end_date: '2026-06-12' }
    expect(computeBilledHours([scoped], '2026-06-01', '2026-06-15')).toBe(36)
  })
  it('defaults null hours_per_day to 8 (period-delta parity)', () => {
    const noHpd = { ...baseRow, hours_per_day: null }
    expect(computeBilledHours([noHpd], '2026-06-01', '2026-06-01')).toBe(8)
  })
  it('handles a 16-day H2 bucket through end-of-month', () => {
    // 1 DS guard × 12h × 16 days (May 16–31) = 192
    expect(computeBilledHours([baseRow], '2026-05-16', '2026-05-31')).toBe(192)
  })
  it('clamps DS and NS independently — NS survives a DS over-decrease', () => {
    const nsRow: BilledIdofRow = { ...baseRow, sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0, sun_ns_count: 1, mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1 }
    const dec: BilledIdofRow = { ...baseRow, request_type: 'decrease', sun_ds_count: 2, mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2, thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: 2 }
    // DS nets to -12/day (clamped to 0); NS contributes 12/day × 1 day = 12
    expect(computeBilledHours([baseRow, dec, nsRow], '2026-06-01', '2026-06-01')).toBe(12)
  })
})

describe('computeTemporaryHoursByShift / computeTemporaryHours', () => {
  it('a plain augmentation (temp +1 DS × 12h, no clamp involved) equals the raw temp contribution', () => {
    const tempRow: BilledIdofRow = { ...baseRow } // 1 DS × 12h every day, permanent baseline already ≥0
    const r = computeTemporaryHoursByShift([baseRow], [tempRow], '2026-06-01', '2026-06-01')
    expect(r).toEqual({ ds: 12, ns: 0, total: 12 })
  })

  it('exactly cancels the matching DTR excess in the deviation verdict, while billed is unchanged', () => {
    // Approved augmentation: +1 DS guard, 12h/day, active for exactly 3 days.
    const augTemp: BilledIdofRow = {
      ...baseRow,
      start_date: '2026-06-01', end_date: '2026-06-03',
    }
    const permRows = [baseRow] // 1 DS guard, 12h/day, unrestricted
    const tempRows = [augTemp]
    const periodStart = '2026-06-01', periodEnd = '2026-06-03'

    const billed = computeBilledHours(permRows, periodStart, periodEnd) // unaffected by temp
    const temp = computeTemporaryHours(permRows, tempRows, periodStart, periodEnd)
    expect(temp).toBe(36) // +1 DS × 12h × 3 days
    expect(billed).toBe(36) // billed = permanent baseline alone, UNCHANGED by the augmentation

    // DTR actual hours mirror the augmentation guard's real rendered shifts —
    // the permanent baseline's hours plus the augmentation's own hours.
    const actualHrs = billed + 36
    const dev = actualHrs - (billed + temp)
    expect(dev).toBe(0) // the augmentation exactly cancels — no unexplained excess
  })

  it('a temporary reduction can never push effective authorization below zero', () => {
    // Permanent: 1 DS guard × 12h/day. Temporary: DECREASE of 2 DS guards/day
    // (bigger than the permanent baseline) — combined would go negative.
    const bigDecrease: BilledIdofRow = {
      ...baseRow, request_type: 'decrease',
      sun_ds_count: 2, mon_ds_count: 2, tue_ds_count: 2, wed_ds_count: 2,
      thu_ds_count: 2, fri_ds_count: 2, sat_ds_count: 2,
    }
    const r = computeTemporaryHoursByShift([baseRow], [bigDecrease], '2026-06-01', '2026-06-01')
    // billed alone (permanent clamped) = 12; delta bottoms out at −12, never lower.
    expect(r.ds).toBe(-12)
    const billed = computeBilledHours([baseRow], '2026-06-01', '2026-06-01')
    expect(billed + r.total).toBe(0) // effective authorization floors at 0, not negative
  })

  it('overlapping temporary lines (increase + decrease) net to their signed sum', () => {
    const tempIncrease: BilledIdofRow = { ...baseRow } // +1 DS × 12h
    const tempDecrease: BilledIdofRow = { ...baseRow, request_type: 'decrease' } // -1 DS × 12h
    const r = computeTemporaryHoursByShift([baseRow], [tempIncrease, tempDecrease], '2026-06-01', '2026-06-01')
    expect(r).toEqual({ ds: 0, ns: 0, total: 0 }) // the two temp lines cancel each other
  })

  it('respects an end-dated temporary line — no contribution past end_date', () => {
    const scopedTemp: BilledIdofRow = { ...baseRow, start_date: '2026-06-10', end_date: '2026-06-11' }
    const r = computeTemporaryHoursByShift([baseRow], [scopedTemp], '2026-06-09', '2026-06-12')
    // Contributes only on 06-10 and 06-11 (2 days × 12h = 24); 06-09 and 06-12 get 0.
    expect(r.ds).toBe(24)
  })

  it('splits DS and NS independently', () => {
    const tempNs: BilledIdofRow = {
      ...baseRow,
      sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0,
      thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
      sun_ns_count: 1, mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1,
      thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1,
    }
    const r = computeTemporaryHoursByShift([baseRow], [tempNs], '2026-06-01', '2026-06-01')
    expect(r).toEqual({ ds: 0, ns: 12, total: 12 })
  })
})

describe('pickTargetBuckets', () => {
  // today 2026-06-10 → current = 2026-06-H1; trailing 8 = 2026-02-H2 … 2026-06-H1
  it('first run (empty table) returns all 8 buckets', () => {
    expect(pickTargetBuckets('2026-06-10', new Set())).toEqual([
      '2026-02-H2', '2026-03-H1', '2026-03-H2', '2026-04-H1',
      '2026-04-H2', '2026-05-H1', '2026-05-H2', '2026-06-H1',
    ])
  })
  it('steady state returns only current + previous', () => {
    const existing = new Set([
      '2026-02-16', '2026-03-01', '2026-03-16', '2026-04-01',
      '2026-04-16', '2026-05-01', '2026-05-16', '2026-06-01',
    ])
    expect(pickTargetBuckets('2026-06-10', existing)).toEqual(['2026-05-H2', '2026-06-H1'])
  })
  it('self-heals a missing middle bucket', () => {
    const existing = new Set([
      '2026-02-16', '2026-03-01', '2026-03-16',
      '2026-04-16', '2026-05-01', '2026-05-16', '2026-06-01',
    ]) // 2026-04-01 missing
    expect(pickTargetBuckets('2026-06-10', existing)).toEqual(['2026-04-H1', '2026-05-H2', '2026-06-H1'])
  })
})

describe('planTemporaryBackfill', () => {
  // baseRow = 1 DS guard × 12h, every day. A temporary +1 DS × 12h augmentation
  // over 2026-05-01..05-05 = +60h in the 2026-05-H1 bucket.
  const aug: BilledIdofRow = { ...baseRow, start_date: '2026-05-01', end_date: '2026-05-05' }
  const perm = new Map([['a', [baseRow]], ['gone', [baseRow]]])

  it('computes temporary_hours only (no billed/actual) for each NULL row, grouped by (period, value)', () => {
    const temp = new Map([['a', [aug]]])
    const plan = planTemporaryBackfill(
      [
        { detachment_id: 'a', period_start: '2026-05-01' },
        { detachment_id: 'b', period_start: '2026-05-01' },
        { detachment_id: 'c', period_start: '2026-05-01' },
      ],
      perm, temp,
    )
    expect(plan).toEqual([
      { period_start: '2026-05-01', temporary_hours: 60, detachment_ids: ['a'] },
      { period_start: '2026-05-01', temporary_hours: 0, detachment_ids: ['b', 'c'] },
    ])
    for (const g of plan) expect(Object.keys(g).sort()).toEqual(['detachment_ids', 'period_start', 'temporary_hours'])
  })

  it('fills rows for a detachment the main pass no longer rewrites (inactive site)', () => {
    const temp = new Map([['gone', [aug]]])
    expect(planTemporaryBackfill([{ detachment_id: 'gone', period_start: '2026-05-01' }], perm, temp))
      .toEqual([{ period_start: '2026-05-01', temporary_hours: 60, detachment_ids: ['gone'] }])
  })

  it('uses the H2 bucket end for a 16th start (augmentation outside it → 0)', () => {
    const temp = new Map([['a', [aug]]])
    expect(planTemporaryBackfill([{ detachment_id: 'a', period_start: '2026-05-16' }], perm, temp))
      .toEqual([{ period_start: '2026-05-16', temporary_hours: 0, detachment_ids: ['a'] }])
  })

  it('no NULL rows → empty plan', () => {
    expect(planTemporaryBackfill([], perm, new Map())).toEqual([])
  })
})
