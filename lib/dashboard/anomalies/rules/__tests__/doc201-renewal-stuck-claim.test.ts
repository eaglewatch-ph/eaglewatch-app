import { describe, it, expect } from 'vitest'
import { selectStuckClaims, type StuckClaimCandidate } from '../doc201-renewal-stuck-claim'

const NOW = Date.parse('2026-12-10T05:00:00Z')

function row(over: Partial<StuckClaimCandidate> = {}): StuckClaimCandidate {
  return {
    id: 'sub-1', status: 'approved', claimId: 'claim-1', decidedAt: '2026-12-10T04:00:00Z', // 60 min before NOW
    employeeId: 'emp-1', fullName: 'Juan Dela Cruz', documentLabel: 'NBI Clearance', detachmentName: 'Store 149', ...over,
  }
}

// Catches: an approval that died half-way (claim set, nothing applied) staying invisible, or a claim whose apply may still be running (< 5 min) being flagged.
describe('selectStuckClaims', () => {
  it('flags an approved row whose claim is older than the stale window', () => {
    const out = selectStuckClaims([row()], NOW)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: 'sub-1', minutes: 60 })
  })

  it('does not flag a fresh claim (an apply may still be running)', () => {
    expect(selectStuckClaims([row({ decidedAt: '2026-12-10T04:58:00Z' })], NOW)).toEqual([])
  })

  it('does not flag an applied row (its claim was consumed) or a pending one', () => {
    expect(selectStuckClaims([row({ claimId: null }), row({ id: 'sub-2', status: 'pending' })], NOW)).toEqual([])
  })
})
