import { describe, it, expect } from 'vitest'
import { isOwnDmc, partitionOwnDmcIds, OWN_DMC_ERROR, dmcQueueStatus } from '@/lib/sa-payroll/review-authority'

describe('review authority', () => {
  it('isOwnDmc matches when the DMC SA is ANY of the caller employee records', () => {
    expect(isOwnDmc(new Set(['emp-1']), 'emp-1')).toBe(true)
    expect(isOwnDmc(new Set(['emp-1', 'emp-9']), 'emp-9')).toBe(true)
    expect(isOwnDmc(new Set(['emp-1']), 'emp-2')).toBe(false)
    expect(isOwnDmc(new Set(), 'emp-1')).toBe(false)
    expect(isOwnDmc(new Set(['emp-1']), null)).toBe(false)
  })

  it('partitionOwnDmcIds keeps order and moves own ids to skipped with the own-DMC reason', () => {
    const r = partitionOwnDmcIds(['a', 'b', 'c'], new Set(['b']))
    expect(r.allowed).toEqual(['a', 'c'])
    expect(r.skipped).toEqual([{ id: 'b', reason: OWN_DMC_ERROR }])
  })

  it('dmcQueueStatus mirrors the queue view (pending + never submitted = draft)', () => {
    expect(dmcQueueStatus({ review_status: 'pending', submitted_at: null })).toBe('draft')
    expect(dmcQueueStatus({ review_status: 'pending', submitted_at: '2026-05-16T00:00:00Z' })).toBe('pending')
    expect(dmcQueueStatus({ review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z' })).toBe('approved')
    expect(dmcQueueStatus({ review_status: 'denied', submitted_at: null })).toBe('denied')
  })
})
