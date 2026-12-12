import { describe, it, expect } from 'vitest'
import { shapeVoteDetails, isAdminViewer, type CoguardVoteRow } from '@/lib/guard-requests/vote-shaping'

// Regression guard for the privacy gate: getAdminAccess() returns a snapshot
// for EVERY logged-in user, so `!!access` is NOT the admin test (it leaks
// names to guards/supervisors — caught by the e2e, fixed here).
describe('isAdminViewer', () => {
  const base = { isAdmin: false, isSuperAdmin: false, isDepartmentManager: false, classifications: [] as string[] }

  it('unauthenticated (null) is not an admin', () => {
    expect(isAdminViewer(null)).toBe(false)
  })

  it('a supervisor / guard snapshot is NOT an admin (the bug that leaked names)', () => {
    expect(isAdminViewer({ ...base })).toBe(false)
  })

  it('legacy admin role → admin', () => {
    expect(isAdminViewer({ ...base, isAdmin: true })).toBe(true)
  })

  it('super_admin → admin', () => {
    expect(isAdminViewer({ ...base, isSuperAdmin: true })).toBe(true)
  })

  it('department_manager → admin', () => {
    expect(isAdminViewer({ ...base, isDepartmentManager: true })).toBe(true)
  })

  it('an admin classification (no legacy role) → admin', () => {
    expect(isAdminViewer({ ...base, classifications: ['discipline'] })).toBe(true)
  })
})

const votes: CoguardVoteRow[] = [
  { id: 'v1', coguard_id: 'e1', coguard_name: 'A. Santos',  vote: 'agree',       voted_at: '2026-06-10T01:00:00Z', notified_at: '2026-06-09T00:00:00Z' },
  { id: 'v2', coguard_id: 'e2', coguard_name: 'B. Reyes',   vote: 'disagree',    voted_at: '2026-06-10T02:00:00Z', notified_at: '2026-06-09T00:00:00Z' },
  { id: 'v3', coguard_id: 'e3', coguard_name: 'C. Lim',     vote: 'no_response', voted_at: null,                    notified_at: '2026-06-09T00:00:00Z' },
]
const supervisor = { name: 'J. Dela Cruz', stance: 'yes' as const, reason: 'ok', remarks: 'standby' }

describe('shapeVoteDetails', () => {
  it('admin sees names, full votes, and the supervisor block', () => {
    const r = shapeVoteDetails({ rawVotes: votes, supervisor, isAdmin: true, myCoguardId: null })
    expect(r.viewerIsAdmin).toBe(true)
    expect(r.votes).toHaveLength(3)
    expect(r.votes[0].coguard_name).toBe('A. Santos')
    expect(r.supervisor).toEqual(supervisor)
    expect(r.counts).toEqual({ agree: 1, disagree: 1, no_response: 1, total: 3 })
  })

  it('PEER payload carries NO names and NO supervisor (privacy invariant)', () => {
    const r = shapeVoteDetails({ rawVotes: votes, supervisor, isAdmin: false, myCoguardId: 'e1' })
    expect(r.viewerIsAdmin).toBe(false)
    expect(r.votes).toEqual([])                 // names never reach a peer
    expect(r.supervisor).toBeNull()             // supervisor stance is admin-only
    expect(JSON.stringify(r)).not.toContain('Santos')
    expect(JSON.stringify(r)).not.toContain('Dela Cruz')
    expect(r.counts).toEqual({ agree: 1, disagree: 1, no_response: 1, total: 3 })
  })

  it('peer still gets their own vote (myVote) so the modal can show it', () => {
    const r = shapeVoteDetails({ rawVotes: votes, supervisor, isAdmin: false, myCoguardId: 'e1' })
    expect(r.myCoguardId).toBe('e1')
    expect(r.myVote).toEqual({ vote: 'agree', voted_at: '2026-06-10T01:00:00Z' })
  })

  it('myVote is null when the viewer is not a co-guard', () => {
    const r = shapeVoteDetails({ rawVotes: votes, supervisor, isAdmin: false, myCoguardId: null })
    expect(r.myVote).toBeNull()
  })

  it('no co-guards (VL/Transfer): empty counts, admin still gets supervisor', () => {
    const r = shapeVoteDetails({ rawVotes: [], supervisor, isAdmin: true, myCoguardId: null })
    expect(r.counts).toEqual({ agree: 0, disagree: 0, no_response: 0, total: 0 })
    expect(r.supervisor).toEqual(supervisor)
    expect(r.votes).toEqual([])
  })

  it('admin with no supervisor recommendation recorded → supervisor null', () => {
    const r = shapeVoteDetails({ rawVotes: votes, supervisor: null, isAdmin: true, myCoguardId: null })
    expect(r.supervisor).toBeNull()
  })
})
