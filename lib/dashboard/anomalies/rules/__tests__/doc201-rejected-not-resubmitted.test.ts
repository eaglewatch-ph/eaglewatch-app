import { describe, it, expect } from 'vitest'
import {
  latestSubmittedAtByPair,
  selectRejectedNotResubmitted,
  DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS,
  type RejectedCandidateRow,
} from '../doc201-rejected-not-resubmitted'

const TODAY = '2026-09-11'

function row(overrides: Partial<RejectedCandidateRow> = {}): RejectedCandidateRow {
  return {
    id: 'sub-1',
    status: 'rejected',
    employeeId: 'emp-1',
    documentTypeId: 'doc-1',
    submittedAt: '2026-09-01T01:00:00Z',
    decidedAt: '2026-09-01T02:00:00Z', // 10 days before TODAY
    rejectedReason: 'Date mismatch',
    fullName: 'Juan Dela Cruz',
    guardCode: 'G-100',
    documentLabel: 'NBI Clearance',
    detachmentName: 'Store 149',
    ...overrides,
  }
}

describe('latestSubmittedAtByPair', () => {
  it('keys by employeeId::documentTypeId and keeps the latest submittedAt', () => {
    const m = latestSubmittedAtByPair([
      { employeeId: 'e1', documentTypeId: 'd1', submittedAt: '2026-09-01T00:00:00Z' },
      { employeeId: 'e1', documentTypeId: 'd1', submittedAt: '2026-09-05T00:00:00Z' },
      { employeeId: 'e1', documentTypeId: 'd2', submittedAt: '2026-09-02T00:00:00Z' },
    ])
    expect(m.get('e1::d1')).toBe('2026-09-05T00:00:00Z')
    expect(m.get('e1::d2')).toBe('2026-09-02T00:00:00Z')
  })

  it('is order-independent', () => {
    const m = latestSubmittedAtByPair([
      { employeeId: 'e1', documentTypeId: 'd1', submittedAt: '2026-09-05T00:00:00Z' },
      { employeeId: 'e1', documentTypeId: 'd1', submittedAt: '2026-09-01T00:00:00Z' },
    ])
    expect(m.get('e1::d1')).toBe('2026-09-05T00:00:00Z')
  })
})

describe('selectRejectedNotResubmitted', () => {
  it('flags a rejected row past the threshold with no later submission for its pair', () => {
    const c = row()
    const latest = latestSubmittedAtByPair([
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: c.submittedAt },
    ])
    const out = selectRejectedNotResubmitted([c], TODAY, latest)
    expect(out).toHaveLength(1)
    expect(out[0].id).toBe('sub-1')
    expect(out[0].daysSince).toBe(10)
  })

  it('excludes a superseded rejection — a later submission exists for the same pair', () => {
    const c = row()
    // The employee resubmitted a week later; the fetch that builds
    // latestByPair sees both rows for the pair.
    const latest = latestSubmittedAtByPair([
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: c.submittedAt },
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: '2026-09-03T00:00:00Z' },
    ])
    expect(selectRejectedNotResubmitted([c], TODAY, latest)).toEqual([])
  })

  it('excludes a rejection that has not yet reached the threshold', () => {
    const c = row({ decidedAt: '2026-09-10T00:00:00Z' }) // 1 day ago
    const latest = latestSubmittedAtByPair([
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: c.submittedAt },
    ])
    expect(selectRejectedNotResubmitted([c], TODAY, latest)).toEqual([])
  })

  it('includes a rejection exactly at the threshold ("at least N days")', () => {
    const c = row({ decidedAt: '2026-09-08T00:00:00Z' }) // exactly 3 days ago
    expect(DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS).toBe(3)
    const latest = latestSubmittedAtByPair([
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: c.submittedAt },
    ])
    const out = selectRejectedNotResubmitted([c], TODAY, latest)
    expect(out).toHaveLength(1)
    expect(out[0].daysSince).toBe(3)
  })

  it('excludes a non-rejected row (defensive — the real query already scopes to status=rejected)', () => {
    const c = row({ status: 'withdrawn' })
    const latest = latestSubmittedAtByPair([
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: c.submittedAt },
    ])
    expect(selectRejectedNotResubmitted([c], TODAY, latest)).toEqual([])
  })

  it('does not let a different employee or document type supersede this pair', () => {
    const c = row()
    const latest = latestSubmittedAtByPair([
      { employeeId: c.employeeId, documentTypeId: c.documentTypeId, submittedAt: c.submittedAt },
      // Same employee, different document — irrelevant to this pair.
      { employeeId: c.employeeId, documentTypeId: 'other-doc', submittedAt: '2026-09-09T00:00:00Z' },
      // Same document type, different employee — also irrelevant.
      { employeeId: 'other-emp', documentTypeId: c.documentTypeId, submittedAt: '2026-09-09T00:00:00Z' },
    ])
    const out = selectRejectedNotResubmitted([c], TODAY, latest)
    expect(out).toHaveLength(1)
  })

  it('sorts worst (longest-sitting) first', () => {
    const older = row({ id: 'old', decidedAt: '2026-08-20T00:00:00Z' })
    const newer = row({ id: 'new', employeeId: 'emp-2', decidedAt: '2026-09-05T00:00:00Z' })
    const latest = latestSubmittedAtByPair([
      { employeeId: older.employeeId, documentTypeId: older.documentTypeId, submittedAt: older.submittedAt },
      { employeeId: newer.employeeId, documentTypeId: newer.documentTypeId, submittedAt: newer.submittedAt },
    ])
    const out = selectRejectedNotResubmitted([newer, older], TODAY, latest)
    expect(out.map((r) => r.id)).toEqual(['old', 'new'])
  })

  it('treats a pair missing from latestByPair as eligible (defensive fallback)', () => {
    const c = row()
    expect(selectRejectedNotResubmitted([c], TODAY, new Map())).toHaveLength(1)
  })
})
