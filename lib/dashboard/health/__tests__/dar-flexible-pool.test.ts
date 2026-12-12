import { describe, it, expect } from 'vitest'
import {
  buildDarFlexiblePool,
  type CoverageRowWithNames,
  type MismatchProjection,
} from '../cards/dar-flexible-pool'

const TODAY = '2026-06-11'

const cov = (over: Partial<CoverageRowWithNames> = {}): CoverageRowWithNames => ({
  id: 'c1',
  detachment_id: 'd1',
  covering_employee_id: 'e1',
  covering_from: '2026-06-01',
  covering_until: '2026-06-30',
  revoked_at: null,
  supervisor_name: 'Juan Cruz',
  detachment_name: 'Alpha Site',
  ...over,
})

const mis = (ds: MismatchProjection['mismatch_ds'], ns: MismatchProjection['mismatch_ns'], id = 'd1'): MismatchProjection => ({
  detachment_id: id,
  mismatch_ds: ds,
  mismatch_ns: ns,
})

describe('buildDarFlexiblePool', () => {
  it('returns zeros on empty inputs', () => {
    const r = buildDarFlexiblePool([], [], TODAY)
    expect(r).toEqual({
      supervisorsCovering: 0,
      detachmentsCovered: 0,
      coverageItems: [],
      coverageTotal: 0,
      mismatchCount: 0,
      enrolledCount: 0,
    })
  })

  it('excludes revoked coverage rows (isCovering gate)', () => {
    const r = buildDarFlexiblePool([cov({ revoked_at: '2026-06-05T00:00:00Z' })], [], TODAY)
    expect(r.coverageTotal).toBe(0)
    expect(r.supervisorsCovering).toBe(0)
  })

  it('excludes coverage windows that do not include today', () => {
    const past = cov({ id: 'c2', covering_from: '2026-05-01', covering_until: '2026-05-31' })
    const future = cov({ id: 'c3', covering_from: '2026-07-01', covering_until: '2026-07-31' })
    const r = buildDarFlexiblePool([past, future], [], TODAY)
    expect(r.coverageTotal).toBe(0)
  })

  it('counts DISTINCT supervisors and detachments', () => {
    // one supervisor covering two detachments
    const rows = [
      cov({ id: 'c1', detachment_id: 'd1' }),
      cov({ id: 'c2', detachment_id: 'd2', detachment_name: 'Bravo Site' }),
    ]
    const r = buildDarFlexiblePool(rows, [], TODAY)
    expect(r.supervisorsCovering).toBe(1)
    expect(r.detachmentsCovered).toBe(2)
    expect(r.coverageTotal).toBe(2)
  })

  it('sorts items soonest-expiring first and caps at 5', () => {
    const rows = ['2026-06-20', '2026-06-12', '2026-06-15', '2026-06-25', '2026-06-13', '2026-06-30'].map(
      (until, i) => cov({ id: `c${i}`, detachment_id: `d${i}`, covering_until: until }),
    )
    const r = buildDarFlexiblePool(rows, [], TODAY)
    expect(r.coverageItems).toHaveLength(5)
    expect(r.coverageItems.map(i => i.until)).toEqual([
      '2026-06-12', '2026-06-13', '2026-06-15', '2026-06-20', '2026-06-25',
    ])
    expect(r.coverageTotal).toBe(6)
  })

  it('falls back to (unknown) when an embed name is null', () => {
    const r = buildDarFlexiblePool([cov({ supervisor_name: null, detachment_name: null })], [], TODAY)
    expect(r.coverageItems[0]).toEqual({
      id: 'c1',
      supervisorName: '(unknown)',
      detachmentName: '(unknown)',
      until: '2026-06-30',
    })
  })

  it('counts a detachment as mismatched when EITHER shift is not match', () => {
    const rows = [
      mis('match', 'match', 'd1'),       // clean
      mis('overshoot', 'match', 'd2'),   // DS mismatch
      mis('match', 'shortfall', 'd3'),   // NS mismatch
      mis(null, null, 'd4'),             // unknown — NOT a mismatch
      mis('shortfall', 'overshoot', 'd5'), // both — counts once
    ]
    const r = buildDarFlexiblePool([], rows, TODAY)
    expect(r.mismatchCount).toBe(3)
    expect(r.enrolledCount).toBe(5)
  })
})
