import { describe, it, expect } from 'vitest'
import { collapseDoc201Submissions } from './profile-facts-types'
import type { Doc201PendingSubmission } from '@/lib/doc201/renewal'

const TODAY = '2026-08-24'

function sub(over: Partial<Doc201PendingSubmission>): Doc201PendingSubmission {
  return {
    id: 'id-1', employeeId: 'emp-1', docKey: 'nbi_clearance', status: 'pending',
    oldExpiry: null, proposedExpiry: '2027-08-24', documentNumber: null,
    fileName: null, submittedAt: '2026-08-20T02:00:00.000Z', rejectedReason: null,
    decidedAt: null, decidedByName: null, selfSubmitted: false,
    ...over,
  }
}

describe('collapseDoc201Submissions', () => {
  it('pending outranks rejected for the same doc, regardless of array order', () => {
    const out = collapseDoc201Submissions([
      sub({ id: 'r', status: 'rejected', decidedAt: '2026-08-22T02:00:00.000Z' }),
      sub({ id: 'p', status: 'pending' }),
    ], TODAY)
    expect(out.get('nbi_clearance')?.status).toBe('pending')
    const out2 = collapseDoc201Submissions([
      sub({ id: 'p', status: 'pending' }),
      sub({ id: 'r', status: 'rejected', decidedAt: '2026-08-22T02:00:00.000Z' }),
    ], TODAY)
    expect(out2.get('nbi_clearance')?.status).toBe('pending')
  })

  it('latest decidedAt wins among multiple rejected', () => {
    const out = collapseDoc201Submissions([
      sub({ id: 'old', status: 'rejected', decidedAt: '2026-08-01T02:00:00.000Z', rejectedReason: 'old' }),
      sub({ id: 'new', status: 'rejected', decidedAt: '2026-08-22T02:00:00.000Z', rejectedReason: 'new' }),
    ], TODAY)
    expect(out.get('nbi_clearance')?.rejectedReason).toBe('new')
  })

  it('computes PHT day ages: daysWaiting from submittedAt, daysSinceDecided from decidedAt', () => {
    // 2026-08-20T02:00Z = 2026-08-20 10:00 PHT → 4 days before 2026-08-24
    const out = collapseDoc201Submissions([sub({})], TODAY)
    expect(out.get('nbi_clearance')?.daysWaiting).toBe(4)
    const rej = collapseDoc201Submissions(
      [sub({ status: 'rejected', decidedAt: '2026-08-22T02:00:00.000Z' })], TODAY)
    expect(rej.get('nbi_clearance')?.daysSinceDecided).toBe(2)
  })

  it('keys are independent; lesc passes through', () => {
    const out = collapseDoc201Submissions([
      sub({ docKey: 'lesc' }),
      sub({ id: 'x', docKey: 'medical_cert', status: 'rejected', decidedAt: '2026-08-22T02:00:00.000Z' }),
    ], TODAY)
    expect(out.get('lesc')?.status).toBe('pending')
    expect(out.get('medical_cert')?.status).toBe('rejected')
    expect(out.size).toBe(2)
  })

  it('ignores any status other than pending/rejected', () => {
    const out = collapseDoc201Submissions([sub({ status: 'withdrawn' as never })], TODAY)
    expect(out.size).toBe(0)
  })
})
