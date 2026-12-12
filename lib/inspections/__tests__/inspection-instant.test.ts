import { describe, expect, it } from 'vitest'
import { inspectionInstant, inspectionInstantMs } from '../inspection-instant'
import { phtDateOf } from '@/lib/datetime/pht'

describe('inspectionInstant', () => {
  it('a dated row filed late is the visit start, not the filing time', () => {
    const r = { inspected_at: '2026-10-05T02:00:00+00:00', submitted_at: '2026-10-08T09:30:00+00:00' }
    expect(inspectionInstant(r)).toBe('2026-10-05T02:00:00+00:00')
  })

  it('an overnight dated row (visit 23:30 -> 00:30 PHT) is the START day', () => {
    // 2026-10-31 23:30 PHT = 15:30 UTC; filed after midnight on Nov 1.
    const r = { inspected_at: '2026-10-31T15:30:00+00:00', submitted_at: '2026-11-01T01:00:00+00:00' }
    expect(phtDateOf(inspectionInstant(r))).toBe('2026-10-31')
  })

  it('a legacy row (inspected_at = submitted_at) is its filing time', () => {
    const r = { inspected_at: '2026-09-01T03:00:00+00:00', submitted_at: '2026-09-01T03:00:00+00:00' }
    expect(inspectionInstant(r)).toBe(r.submitted_at)
  })

  it('DET rows (no inspected_at) fall back to submitted_at', () => {
    expect(inspectionInstant({ submitted_at: '2026-09-02T00:00:00+00:00' })).toBe('2026-09-02T00:00:00+00:00')
    expect(inspectionInstant({ inspected_at: null, submitted_at: '2026-09-02T00:00:00+00:00' })).toBe('2026-09-02T00:00:00+00:00')
  })

  it('ms compares across spellings of the same instant', () => {
    expect(inspectionInstantMs({ inspected_at: '2026-10-05T02:00:00.000Z', submitted_at: 'x' }))
      .toBe(inspectionInstantMs({ inspected_at: '2026-10-05T10:00:00+08:00', submitted_at: 'x' }))
  })
})
