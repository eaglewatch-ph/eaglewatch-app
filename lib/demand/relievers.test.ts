import { describe, it, expect } from 'vitest'
import {
  parseRelieverRatio,
  aggregateRelieverWeek,
  combineAtoms,
  floorDemand,
  computePoolFigures,
  type IdofRowLike,
} from './relievers'
import type { PoolAtom } from './pool-inputs'

describe('parseRelieverRatio', () => {
  it('parses K from common ratios', () => {
    expect(parseRelieverRatio('4:1')).toBe(4)
    expect(parseRelieverRatio('5:1')).toBe(5)
    expect(parseRelieverRatio('6:1')).toBe(6)
  })
  it('tolerates whitespace', () => {
    expect(parseRelieverRatio(' 6 :1')).toBe(6)
  })
  it('returns null for missing / invalid', () => {
    expect(parseRelieverRatio(null)).toBeNull()
    expect(parseRelieverRatio(undefined)).toBeNull()
    expect(parseRelieverRatio('')).toBeNull()
    expect(parseRelieverRatio('0:1')).toBeNull()
    expect(parseRelieverRatio('abc')).toBeNull()
  })
  // compute_demand_snapshot's pool_k mirrors this regex in SQL (substring(... from '^\s*(\d+)\s*:') with n > 0); sub_detachments_parity.test.sql
  // asserts the same shapes, so change both together.
  it('accepts only a leading positive integer before the colon (SQL pool_k parity shapes)', () => {
    expect(parseRelieverRatio('4.5:1')).toBeNull()
    expect(parseRelieverRatio('-4:1')).toBeNull()
    expect(parseRelieverRatio('00:1')).toBeNull()
    expect(parseRelieverRatio('04:1')).toBe(4)
    expect(parseRelieverRatio('4:2')).toBe(4) // nothing after the colon is checked
  })
})

// ── aggregateRelieverWeek ────────────────────────────────────────────────
// IDOF DOW columns are Sun..Sat. A `today` of 2026-06-08 is a MONDAY
// (new Date('2026-06-08T12:00:00Z').getUTCDay() === 1).
const MONDAY = '2026-06-08'

function inc(over: Partial<IdofRowLike>): IdofRowLike {
  return { request_type: 'increase', post_type: 'permanent', start_date: null, end_date: null, ...over }
}
function dec(over: Partial<IdofRowLike>): IdofRowLike {
  return { request_type: 'decrease', post_type: 'permanent', start_date: null, end_date: null, ...over }
}

describe('aggregateRelieverWeek — peaks (max across the week)', () => {
  it('requiredRegular is the PEAK DOW count, not the sum', () => {
    const rows: IdofRowLike[] = [
      inc({ mon_ds_count: 5, tue_ds_count: 8, wed_ds_count: 3, mon_ns_count: 2, tue_ns_count: 7 }),
    ]
    const w = aggregateRelieverWeek(rows, MONDAY)
    expect(w.requiredRegularDs).toBe(8) // max(5,8,3,...)
    expect(w.requiredRegularNs).toBe(7) // max(2,7,...)
  })

  it('peaks sum across multiple increase rows per day (then max)', () => {
    const rows: IdofRowLike[] = [
      inc({ mon_ds_count: 4, tue_ds_count: 4 }),
      inc({ mon_ds_count: 3, tue_ds_count: 1 }),
    ]
    const w = aggregateRelieverWeek(rows, MONDAY)
    // Mon=7, Tue=5 → peak 7.
    expect(w.requiredRegularDs).toBe(7)
  })
})

describe('aggregateRelieverWeek — reductions (sum of decreases)', () => {
  it('reductionDs/Ns sum decrease rows across the week', () => {
    const rows: IdofRowLike[] = [
      dec({ mon_ds_count: 1, tue_ds_count: 2, wed_ds_count: 3, mon_ns_count: 1, fri_ns_count: 4 }),
    ]
    const w = aggregateRelieverWeek(rows, MONDAY)
    expect(w.reductionDs).toBe(6) // 1+2+3
    expect(w.reductionNs).toBe(5) // 1+4
  })

  it('increase rows never count as reductions and vice versa', () => {
    const rows: IdofRowLike[] = [
      inc({ mon_ds_count: 10 }),
      dec({ mon_ds_count: 4 }),
    ]
    const w = aggregateRelieverWeek(rows, MONDAY)
    expect(w.requiredRegularDs).toBe(10) // increase bucket only
    expect(w.reductionDs).toBe(4) // decrease bucket only — NOT netted to 6
    expect(w.todayReductionDs).toBe(4)
  })
})

describe("aggregateRelieverWeek — today's DOW reduction", () => {
  it('picks the reduction on the exact DOW of `today`', () => {
    const rows: IdofRowLike[] = [
      dec({ mon_ds_count: 2, tue_ds_count: 9, mon_ns_count: 1, tue_ns_count: 5 }),
    ]
    // today = Monday → today's reduction is the Monday column only.
    const w = aggregateRelieverWeek(rows, MONDAY)
    expect(w.todayReductionDs).toBe(2)
    expect(w.todayReductionNs).toBe(1)
    // weekly sums still include Tuesday.
    expect(w.reductionDs).toBe(11)
    expect(w.reductionNs).toBe(6)
  })

  it("today's reduction follows a different `today` DOW", () => {
    const SUNDAY = '2026-06-07' // getUTCDay() === 0
    const rows: IdofRowLike[] = [dec({ sun_ds_count: 3, mon_ds_count: 9 })]
    expect(aggregateRelieverWeek(rows, SUNDAY).todayReductionDs).toBe(3)
    expect(aggregateRelieverWeek(rows, MONDAY).todayReductionDs).toBe(9)
  })
})

describe('aggregateRelieverWeek — scoping', () => {
  it('ignores rows whose validity window excludes today', () => {
    const rows: IdofRowLike[] = [
      inc({ mon_ds_count: 5, end_date: '2026-06-01' }), // ended before today
      inc({ mon_ds_count: 7, start_date: '2026-07-01' }), // starts after today
      inc({ mon_ds_count: 3, start_date: '2026-06-01', end_date: '2026-12-31' }), // in window
    ]
    const w = aggregateRelieverWeek(rows, MONDAY)
    expect(w.requiredRegularDs).toBe(3) // only the in-window row
  })

  it('includes rows whose window straddles today (inclusive bounds)', () => {
    const rows: IdofRowLike[] = [
      inc({ mon_ds_count: 4, start_date: MONDAY, end_date: MONDAY }),
    ]
    expect(aggregateRelieverWeek(rows, MONDAY).requiredRegularDs).toBe(4)
  })

  it('filters out non-permanent post types', () => {
    const rows: IdofRowLike[] = [
      inc({ mon_ds_count: 9, post_type: 'temporary' }),
      inc({ mon_ds_count: 2, post_type: 'permanent' }),
    ]
    expect(aggregateRelieverWeek(rows, MONDAY).requiredRegularDs).toBe(2)
  })
})

const atom = (over: Partial<PoolAtom>): PoolAtom => ({
  mainId: 'm', memberIds: ['m'], relieverRatio: '4:1', k: 4,
  regDs: 0, regNs: 0, augDs: 0, augNs: 0, weekPeakDs: 0, weekPeakNs: 0, weekRedDs: 0, weekRedNs: 0, weekRed: 0,
  todayRedDs: 0, todayRedNs: 0, onDuty: 0, incoming: 0, ...over,
})

describe('combineAtoms — §4 displayed unit', () => {
  it('floor-once across two unrelated 6-post detachments at 4:1 → 3 (keeps relievers.test.ts:87)', () => {
    const a = atom({ weekPeakDs: 6, regDs: 6 })
    expect(combineAtoms([a, { ...a, mainId: 'n' }], '4:1').relieversNeeded).toBe(3)
  })
  it('mixed ratios: each atom at its own K (6@4:1 + 6@6:1 = 1.5 + 1.0 → 2), not the cluster ratio', () => {
    const f = combineAtoms([atom({ weekPeakDs: 6 }), atom({ mainId: 'n', weekPeakDs: 6, relieverRatio: '6:1', k: 6 })], '4:1')
    expect(f.relieverDemandFrac).toBeCloseTo(2.5, 9)
    expect(f.relieversNeeded).toBe(2)
  })
  it('floating point: six 1-post atoms at 6:1 → 1, not 0', () => {
    const one = atom({ weekPeakDs: 1, relieverRatio: '6:1', k: 6 })
    expect(combineAtoms(Array.from({ length: 6 }, (_, i) => ({ ...one, mainId: `a${i}` })), '6:1').relieversNeeded).toBe(1)
  })
  it('cushion nets across atoms (over-staffed and under-staffed members cancel)', () => {
    const f = combineAtoms([atom({ regDs: 5, onDuty: 8 }), atom({ mainId: 'n', regDs: 5, onDuty: 2 })], '4:1')
    expect(f.regularGap).toBe(0)
    expect(f.cushion).toBe(0)
  })
  it('no ratio → no reliever demand, MDDBDO undefined', () => {
    const f = computePoolFigures(atom({ relieverRatio: null, k: null, weekPeakDs: 8, regDs: 8, onDuty: 10 }))
    expect(f.relieversNeeded).toBe(0)
    expect(f.mddbdoState).toBe('undefined')
  })
  it('MDDBDO = R / (A + W/K) with today’s cushion', () => {
    const f = computePoolFigures(atom({ weekPeakDs: 8, regDs: 6, onDuty: 9, todayRedDs: 2 }))
    // R = 8, A = 3, W = 2, K = 4 → 8 / 3.5
    expect(f.mddbdo).toBeCloseTo(8 / 3.5, 9)
  })
  it('floorDemand tolerates float noise only', () => {
    expect(floorDemand(0.9999999999999999)).toBe(1)
    expect(floorDemand(0.99)).toBe(0)
    expect(floorDemand(-0.5)).toBe(-1)
  })
})
