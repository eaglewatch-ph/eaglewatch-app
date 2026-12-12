import { describe, it, expect } from 'vitest'
import { detachmentsMissingDdo } from '@/lib/dashboard/anomalies/rules/missing-ddo'

const dets = [{ id: 'd1', name: 'Alpha' }, { id: 'd2', name: 'Bravo' }]

describe('detachmentsMissingDdo', () => {
  it('returns detachments with no non-voided DDO covering today', () => {
    const ddos = [{ detachment_id: 'd1', period_start: '2026-06-01', period_end: '2026-06-30', voided_at: null }]
    expect(detachmentsMissingDdo(dets, ddos, '2026-06-15').map((d) => d.id)).toEqual(['d2'])
  })
  it('a voided covering DDO does not count as covered', () => {
    const ddos = [{ detachment_id: 'd1', period_start: '2026-06-01', period_end: '2026-06-30', voided_at: '2026-06-02T00:00:00Z' }]
    expect(detachmentsMissingDdo(dets, ddos, '2026-06-15').map((d) => d.id)).toEqual(['d1', 'd2'])
  })
})
