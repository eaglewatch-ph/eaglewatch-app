// app/dashboard/admin/deployment/expiring-files/missing/coverage.test.ts
import { describe, expect, it } from 'vitest'
import { coveragePct } from './coverage'

describe('coveragePct', () => {
  it('returns 100 when nobody is missing the document', () => {
    expect(coveragePct(1985, 0)).toBe(100)
  })

  it('returns 0 when nobody applicable holds the document', () => {
    expect(coveragePct(10, 10)).toBe(0)
  })

  it('returns 100 for an applicable population of 0 (caller treats this as N/A, not a failure)', () => {
    // applicable === 0 means missing === 0 too, so the "nobody is missing
    // it" branch wins — callers gate the N/A label on applicable === 0
    // separately, this helper is never asked to render in that case.
    expect(coveragePct(0, 0)).toBe(100)
  })

  it('clamps a near-100% rounding to 99, never a false 100', () => {
    // 1979 of 1985 held rounds to 100% but 6 guards are still missing it.
    expect(coveragePct(1985, 6)).toBe(99)
  })

  it('clamps a near-0% rounding to 1, never a false 0', () => {
    expect(coveragePct(1985, 1979)).toBe(1)
  })

  it('reports an honest mid-range percentage unclamped', () => {
    expect(coveragePct(100, 25)).toBe(75)
  })
})
