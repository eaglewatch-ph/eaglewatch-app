// lib/experience/band-filter.test.ts
import { describe, expect, it } from 'vitest'
import { applyExperienceBandFilter } from './band-filter'
import type { ExperienceBand } from './types'

/** Minimal chainable recorder standing in for a PostgREST query builder. */
function recorder() {
  const calls: { op: string; col: string; val: unknown }[] = []
  const q: any = {
    eq: (col: string, val: unknown) => { calls.push({ op: 'eq', col, val }); return q },
    gte: (col: string, val: unknown) => { calls.push({ op: 'gte', col, val }); return q },
    lt: (col: string, val: unknown) => { calls.push({ op: 'lt', col, val }); return q },
  }
  return { q, calls }
}

describe('applyExperienceBandFilter', () => {
  it('emits INTEGER day bounds — experience_ew_days is an int column and a', () => {
    // fractional literal ("365.25") is rejected by PostgREST with 22P02,
    // 400-ing the whole query (the facet silently rendered zero rows until
    // this was caught live). Ceiling preserves yearsBand's semantics.
    for (const band of ['<1y', '1-3y', '3-5y', '5-10y', '10y+'] as ExperienceBand[]) {
      const { q, calls } = recorder()
      applyExperienceBandFilter(q, band)
      for (const c of calls.filter(c => c.col === 'experience_ew_days')) {
        expect(Number.isInteger(c.val), `${band} ${c.op} ${c.val} must be an integer`).toBe(true)
      }
    }
  })

  it('1-3y bounds match yearsBand integer-day semantics (366 ≤ days < 1096)', () => {
    const { q, calls } = recorder()
    applyExperienceBandFilter(q, '1-3y')
    expect(calls).toEqual([
      { op: 'eq', col: 'experience_has_usable_start', val: true },
      { op: 'gte', col: 'experience_ew_days', val: 366 },   // days >= 365.25 ⇔ >= 366
      { op: 'lt', col: 'experience_ew_days', val: 1096 },   // days < 1095.75 ⇔ < 1096
    ])
  })

  it('10y+ is open-ended; unknown filters on has_usable_start only', () => {
    const a = recorder()
    applyExperienceBandFilter(a.q, '10y+')
    expect(a.calls.some(c => c.op === 'lt')).toBe(false)
    const b = recorder()
    applyExperienceBandFilter(b.q, 'unknown')
    expect(b.calls).toEqual([{ op: 'eq', col: 'experience_has_usable_start', val: false }])
  })
})
