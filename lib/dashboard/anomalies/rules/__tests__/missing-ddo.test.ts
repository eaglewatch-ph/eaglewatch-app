import { describe, it, expect } from 'vitest'
import { detachmentsMissingDdo } from '../missing-ddo'

const det = (id: string, name: string) => ({ id, name })

describe('detachmentsMissingDdo', () => {
  const today = '2026-06-15'
  it('flags detachments with no covering DDO row', () => {
    const dets = [det('a', 'Alpha'), det('b', 'Bravo')]
    const ddos = [{ detachment_id: 'a', period_start: '2026-06-01', period_end: '2026-06-30', voided_at: null }]
    expect(detachmentsMissingDdo(dets, ddos, today).map((d) => d.id)).toEqual(['b'])
  })
  it('a voided covering DDO does NOT count', () => {
    const dets = [det('a', 'Alpha')]
    const ddos = [{ detachment_id: 'a', period_start: '2026-06-01', period_end: '2026-06-30', voided_at: '2026-06-10T00:00:00Z' }]
    expect(detachmentsMissingDdo(dets, ddos, today).map((d) => d.id)).toEqual(['a'])
  })
  it('a wrong-month DDO does NOT count', () => {
    const dets = [det('a', 'Alpha')]
    const ddos = [{ detachment_id: 'a', period_start: '2026-05-01', period_end: '2026-05-31', voided_at: null }]
    expect(detachmentsMissingDdo(dets, ddos, today).map((d) => d.id)).toEqual(['a'])
  })
  it('returns [] when every active detachment is covered', () => {
    const dets = [det('a', 'Alpha')]
    const ddos = [{ detachment_id: 'a', period_start: '2026-06-01', period_end: '2026-06-30', voided_at: null }]
    expect(detachmentsMissingDdo(dets, ddos, today)).toEqual([])
  })
})
