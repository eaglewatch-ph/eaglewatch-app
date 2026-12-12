import { describe, it, expect } from 'vitest'
import { toQueueVerification, unannotatedSignals, LEGACY_VERDICT, UNAVAILABLE_VERDICT } from '@/lib/sa-payroll/queue-signals'

describe('toQueueVerification', () => {
  it('match and not-checked → null (no pill)', () => {
    expect(toQueueVerification({ kind: 'match' })).toBeNull()
    expect(toQueueVerification(undefined)).toBeNull()
  })
  it('changed carries both totals', () => {
    expect(toQueueVerification({ kind: 'changed', storedHours: 86.5, currentHours: 91 }))
      .toEqual({ kind: 'changed', storedHours: 86.5, currentHours: 91 })
  })
  it('legacy stays legacy; anything else unknown → unavailable (never silently clean)', () => {
    expect(toQueueVerification({ kind: 'legacy' })).toEqual({ kind: 'legacy' })
    expect(toQueueVerification({ kind: 'unavailable' })).toEqual({ kind: 'unavailable' })
    expect(toQueueVerification({ kind: 'something-new' })).toEqual({ kind: 'unavailable' })
  })
  it('returns the shared FROZEN constants, never a fresh literal (identity survives the conversion)', () => {
    expect(toQueueVerification({ kind: 'unavailable' })).toBe(UNAVAILABLE_VERDICT)
    expect(toQueueVerification({ kind: 'something-new' })).toBe(UNAVAILABLE_VERDICT)
    expect(toQueueVerification({ kind: 'legacy' })).toBe(LEGACY_VERDICT)
    expect(Object.isFrozen(LEGACY_VERDICT)).toBe(true)
    expect(LEGACY_VERDICT).toEqual({ kind: 'legacy' })
  })
})

describe('unannotatedSignals (a row with no annotation entry)', () => {
  it('uses the ONE shared unavailable default (frozen, so no caller can turn it into "clean")', () => {
    expect(unannotatedSignals('pending', '2026-10-01T00:00:00Z').verification).toBe(UNAVAILABLE_VERDICT)
    expect(UNAVAILABLE_VERDICT).toEqual({ kind: 'unavailable' })
    expect(Object.isFrozen(UNAVAILABLE_VERDICT)).toBe(true)
  })
  it('is unknown, never zero: a pending row is "unavailable", a draft is "refusals unavailable"', () => {
    expect(unannotatedSignals('pending', '2026-10-01T00:00:00Z')).toEqual({ verification: { kind: 'unavailable' }, refusedSubmit: null, refusalsUnavailable: false, pendingCorrections: null, pendingUnavailable: true, fixesApplied: 0, fixesUnavailable: true })
    expect(unannotatedSignals('draft', null)).toEqual({ verification: null, refusedSubmit: null, refusalsUnavailable: true, pendingCorrections: null, pendingUnavailable: true, fixesApplied: 0, fixesUnavailable: true })
  })
  it('the applied-fix count is unknown (never zero fixes) for every unannotated row, whatever its status', () => {
    for (const [status, at] of [['pending', 'x'], ['draft', null], ['approved', 'x']] as const) expect(unannotatedSignals(status, at)).toMatchObject({ fixesApplied: 0, fixesUnavailable: true })
  })
  it('the waiting-requests read is unknown (never zero) for every unannotated row, whatever its status', () => {
    for (const [status, at] of [['pending', 'x'], ['draft', null], ['approved', 'x']] as const) expect(unannotatedSignals(status, at)).toMatchObject({ pendingCorrections: null, pendingUnavailable: true })
  })
  it('refusalsUnavailable is draft-only (submitted_at null), matching annotateQueueRows', () => {
    for (const status of ['pending', 'approved', 'rejected']) {
      expect(unannotatedSignals(status, '2026-10-01T00:00:00Z').refusalsUnavailable).toBe(false)
    }
    expect(unannotatedSignals('draft', null).refusalsUnavailable).toBe(true)
  })
})
