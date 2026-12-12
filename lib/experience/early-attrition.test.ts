import { describe, it, expect } from 'vitest'
import {
  EARLY_EXIT_DAYS, MID_EARLY_EXIT_DAYS, earlyAttrition, earlyAttritionByReason, earlyAttritionSeries,
  isEarlyExit, isMidEarlyExit,
} from './early-attrition'
import { DAYS_PER_YEAR } from './constants'
import type { LostRow } from './types'

/** Build a lost row whose closing stint was exactly `days` long (null = undated). */
function lost(exitDate: string, days: number | null): LostRow {
  const tenureAtExitYears = days == null ? null : days / DAYS_PER_YEAR
  return {
    id: `g${exitDate}-${days}`, name: 'X', code: null,
    exitDate, reason: 'resigned', detachmentId: null, detachment: 'Unassigned',
    tenureAtExitYears, totalYearsLost: tenureAtExitYears ?? 0,
  }
}

describe('isEarlyExit / isMidEarlyExit', () => {
  it('treats the 90-day boundary as NOT early (day 90 is the 91st day)', () => {
    expect(isEarlyExit(lost('2026-07-01', 89))).toBe(true)
    expect(isEarlyExit(lost('2026-07-01', EARLY_EXIT_DAYS))).toBe(false)
    expect(isMidEarlyExit(lost('2026-07-01', EARLY_EXIT_DAYS))).toBe(true)
  })
  it('treats the 180-day boundary as outside the mid-early bucket', () => {
    expect(isMidEarlyExit(lost('2026-07-01', MID_EARLY_EXIT_DAYS - 1))).toBe(true)
    expect(isMidEarlyExit(lost('2026-07-01', MID_EARLY_EXIT_DAYS))).toBe(false)
  })
  it('counts a same-day exit as early', () => {
    expect(isEarlyExit(lost('2026-07-01', 0))).toBe(true)
  })
  it('never classifies an undated exit as early — unknown is not zero', () => {
    expect(isEarlyExit(lost('2026-07-01', null))).toBe(false)
    expect(isMidEarlyExit(lost('2026-07-01', null))).toBe(false)
  })
})

describe('earlyAttrition', () => {
  it('divides by DATED exits, not by all exits', () => {
    // 1 early + 1 late dated, plus 2 undated. 1/2 = 50%, not 1/4 = 25%.
    const k = earlyAttrition([
      lost('2026-07-01', 10), lost('2026-07-02', 800),
      lost('2026-07-03', null), lost('2026-07-04', null),
    ])
    expect(k.pct).toBe(50)
    expect(k.early).toBe(1)
    expect(k.dated).toBe(2)
    expect(k.undated).toBe(2)
    expect(k.total).toBe(4)
  })

  it('reports the 90-180 day bucket separately from the early one', () => {
    const k = earlyAttrition([lost('2026-07-01', 30), lost('2026-07-02', 120), lost('2026-07-03', 400)])
    expect(k.early).toBe(1)
    expect(k.midEarly).toBe(1)
    expect(k.dated).toBe(3)
  })

  it('returns null pct (not 0) when no exit is dated', () => {
    const k = earlyAttrition([lost('2026-07-01', null), lost('2026-07-02', null)])
    expect(k.pct).toBeNull()
    expect(k.dated).toBe(0)
    expect(k.undated).toBe(2)
  })

  it('returns null pct for an empty set', () => {
    expect(earlyAttrition([])).toEqual({ pct: null, early: 0, midEarly: 0, dated: 0, undated: 0, backouts: 0, total: 0 })
  })

  it('back-outs sit outside BOTH sides of the ratio, in their own count', () => {
    // 1 early + 1 late dated exit → 50%. The two back-outs (one with a
    // paperwork-span tenure that lostRows would have nulled anyway, one
    // undated) must not enter early/dated/undated: before this rule they were
    // 175 of the headline's 314 "early exits".
    const k = earlyAttrition([
      lost('2026-07-01', 10), lost('2026-07-02', 800),
      { ...lost('2026-07-03', null), reason: 'backout' },
      { ...lost('2026-07-04', null), reason: 'backout' },
    ])
    expect(k.pct).toBe(50)
    expect(k.early).toBe(1)
    expect(k.dated).toBe(2)
    expect(k.undated).toBe(0)
    expect(k.backouts).toBe(2)
    expect(k.total).toBe(4)
  })

  it('reports 100% when every dated exit is early', () => {
    expect(earlyAttrition([lost('2026-07-01', 1), lost('2026-07-02', 89)]).pct).toBe(100)
  })
})

describe('earlyAttritionSeries', () => {
  it('returns 12 months oldest-first ending in today’s month', () => {
    const s = earlyAttritionSeries([], '2026-07-21')
    expect(s).toHaveLength(12)
    expect(s[0].month).toBe('2025-08')
    expect(s[11].month).toBe('2026-07')
  })

  it('buckets by exit month and computes each month independently', () => {
    const s = earlyAttritionSeries([
      lost('2026-06-05', 10), lost('2026-06-20', 500),   // Jun: 1/2 = 50%
      lost('2026-07-05', 10), lost('2026-07-06', 20),    // Jul: 2/2 = 100%
    ], '2026-07-21')
    expect(s.find(p => p.month === '2026-06')!.pct).toBe(50)
    expect(s.find(p => p.month === '2026-07')!.pct).toBe(100)
  })

  it('gives a month with only undated exits a null pct, not 0', () => {
    const jun = earlyAttritionSeries([lost('2026-06-05', null)], '2026-07-21')
      .find(p => p.month === '2026-06')!
    expect(jun.pct).toBeNull()
    expect(jun.total).toBe(1)
    expect(jun.undated).toBe(1)
  })

  it('ignores exits outside the trailing 12-month window', () => {
    const s = earlyAttritionSeries([lost('2024-01-01', 5)], '2026-07-21')
    expect(s.every(p => p.total === 0 && p.pct === null)).toBe(true)
  })
})

/** Lost row with an explicit exit reason. */
function lostFor(reason: string, exitDate: string, days: number | null): LostRow {
  return { ...lost(exitDate, days), id: `${reason}-${exitDate}-${days}`, reason }
}

describe('earlyAttritionByReason', () => {
  it('computes each reason independently', () => {
    const rows = earlyAttritionByReason([
      lostFor('awol_permanent', '2026-07-01', 10),
      lostFor('awol_permanent', '2026-07-02', 20),
      lostFor('awol_permanent', '2026-07-03', 900),
      lostFor('resigned', '2026-07-04', 900),
      lostFor('resigned', '2026-07-05', 800),
    ])
    const awol = rows.find(r => r.reason === 'awol_permanent')!
    const resigned = rows.find(r => r.reason === 'resigned')!
    expect(awol.early).toBe(2)
    expect(awol.dated).toBe(3)
    expect(awol.pct).toBeCloseTo(66.67, 1)
    expect(resigned.early).toBe(0)
    expect(resigned.pct).toBe(0)
  })

  it('sorts by early-exit count descending, then by reason for determinism', () => {
    const rows = earlyAttritionByReason([
      lostFor('resigned', '2026-07-01', 10),
      lostFor('dismissed', '2026-07-02', 10),
      lostFor('dismissed', '2026-07-03', 10),
      lostFor('awol_permanent', '2026-07-04', 10),
    ])
    // dismissed 2 early; awol_permanent and resigned 1 each -> alphabetical tiebreak.
    expect(rows.map(r => r.reason)).toEqual(['dismissed', 'awol_permanent', 'resigned'])
  })

  it('back-outs get no row — they never started, so "left early" does not describe them', () => {
    const rows = earlyAttritionByReason([
      lostFor('backout', '2026-07-01', 10),
      lostFor('resigned', '2026-07-02', 10),
    ])
    expect(rows.map(r => r.reason)).toEqual(['resigned'])
  })

  it('omits reasons with no exits rather than plotting an empty bar', () => {
    const rows = earlyAttritionByReason([lostFor('resigned', '2026-07-01', 10)])
    expect(rows.map(r => r.reason)).toEqual(['resigned'])
  })

  it('keeps a reason whose exits are all undated, with a null rate', () => {
    const rows = earlyAttritionByReason([lostFor('awol_permanent', '2026-07-01', null)])
    expect(rows[0]).toMatchObject({ reason: 'awol_permanent', total: 1, undated: 1, dated: 0, early: 0, pct: null })
  })

  it('splits the same guard set the aggregate roll-up sees — totals reconcile', () => {
    // Back-outs included on purpose: they get no per-reason row, so the split
    // totals reconcile against the aggregate MINUS its `backouts` figure —
    // the same relationship the panel + footnote present together.
    const all = [
      lostFor('awol_permanent', '2026-07-01', 10), lostFor('awol_permanent', '2026-07-02', 900),
      lostFor('resigned', '2026-07-03', 20), lostFor('resigned', '2026-07-04', null),
      lostFor('dismissed', '2026-07-05', 120),
      lostFor('backout', '2026-07-06', null),
    ]
    const agg = earlyAttrition(all)
    const split = earlyAttritionByReason(all)
    expect(split.reduce((s, r) => s + r.early, 0)).toBe(agg.early)
    expect(split.reduce((s, r) => s + r.midEarly, 0)).toBe(agg.midEarly)
    expect(split.reduce((s, r) => s + r.dated, 0)).toBe(agg.dated)
    expect(split.reduce((s, r) => s + r.undated, 0)).toBe(agg.undated)
    expect(split.reduce((s, r) => s + r.total, 0)).toBe(agg.total - agg.backouts)
    expect(agg.backouts).toBe(1)
  })
})
