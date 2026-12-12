// The Queue card's chip and fact line for a waiting return request (#2609 PR 3b-2b). Each case names the failure it catches.
import { describe, expect, it } from 'vitest'
import { queueCardChip, queueCardFact } from '../queue-card'
import type { GuardMovementRow } from '../guard-movement-config'

const row = (over: Partial<GuardMovementRow> = {}) => ({
  id: 'm1', movement_type: 'request_back_to_duty', review_status: 'pending', guard_already_on_duty: false,
  created_at: '2026-12-05T02:00:00Z', submitted_by: 'u1', submitted_by_admin: false, rbtd_leave_type: 'on_sick_leave', prior_status: null,
  effective_date: '2026-12-05', expected_return: null, rbtd_proof: null, ...over,
}) as unknown as GuardMovementRow

describe('queueCardChip: Do not return', () => {
  it('ranks after Discipline case and before Already on duty', () => {
    // Catches: the screening recommendation hiding a discipline case, or being hidden behind a lower-priority chip.
    const both = row({ rbtd_recommendation: 'do_not_return', rbtd_is_discipline_case: true, guard_already_on_duty: true })
    expect(queueCardChip(both)?.key).toBe('discipline_case')
    expect(queueCardChip(row({ rbtd_recommendation: 'do_not_return', guard_already_on_duty: true }))?.key).toBe('do_not_return')
    expect(queueCardChip(row({ rbtd_recommendation: 'do_not_return', review_status: 'flagged' }))?.key).toBe('do_not_return')
  })

  it('a back-to-duty recommendation, or another movement type, gets no such chip', () => {
    // Catches: "Do not return" on a request that recommends returning, or on a report that has no such field.
    expect(queueCardChip(row({ rbtd_recommendation: 'back_to_duty' }))).toBeNull()
    expect(queueCardChip(row({ movement_type: 'on_sick_leave', rbtd_recommendation: 'do_not_return' }))).toBeNull()
  })
})

describe('queueCardFact: proof', () => {
  const fact = (proof: GuardMovementRow['rbtd_proof']) => queueCardFact(row({ rbtd_proof: proof }), '2026-12-08')

  it('says "Proof: —" for an unknown count and "Proof: none" for a real zero, never "0"', () => {
    // Catches: an unknown count read as "no proof", which would tilt the approve decision.
    expect(fact({ count: null, files: [] })).toMatch(/ · Proof: —$/)
    expect(fact({ count: 0, files: [] })).toMatch(/ · Proof: none$/)
    expect(fact({ count: 0, files: [] })).not.toContain('0 file')
  })

  it('counts files in the singular and plural', () => {
    // Catches: "1 files".
    expect(fact({ count: 1, files: [] })).toMatch(/ · Proof: 1 file$/)
    expect(fact({ count: 3, files: [] })).toMatch(/ · Proof: 3 files$/)
  })

  it('an approved request and other reports carry no proof text', () => {
    // Catches: the Proof text leaking onto rows that are no longer waiting.
    const proof = { count: 2, files: [] }
    expect(queueCardFact(row({ review_status: 'approved_back_to_duty', rbtd_proof: proof }), '2026-12-08')).not.toContain('Proof')
    expect(queueCardFact(row({ movement_type: 'on_sick_leave', rbtd_proof: proof }), '2026-12-08')).not.toContain('Proof')
  })
})
