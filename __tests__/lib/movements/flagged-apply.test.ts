import { describe, it, expect } from 'vitest'
import { isApplyingTransition, isRevertingTransition } from '@/lib/movements/status-transitions'

describe('isApplyingTransition — flag/ack apply gate (F1a)', () => {
  it('true for pending|needs_review → acknowledged|flagged', () => {
    for (const f of ['pending','needs_review'] as const)
      for (const t of ['acknowledged','flagged'] as const)
        expect(isApplyingTransition(f, t)).toBe(true)
  })
  it('false for non-applying transitions', () => {
    expect(isApplyingTransition('flagged','pending')).toBe(false)
    expect(isApplyingTransition('acknowledged','cancelled')).toBe(false)
    expect(isApplyingTransition('pending','cancelled')).toBe(false)
    expect(isApplyingTransition('approved_back_to_duty','back_to_duty')).toBe(false)
  })
})
describe('isRevertingTransition — un-apply gate (F1b)', () => {
  it('true for acknowledged→cancelled|pending and flagged→pending', () => {
    expect(isRevertingTransition('acknowledged','cancelled')).toBe(true)
    expect(isRevertingTransition('acknowledged','pending')).toBe(true)
    expect(isRevertingTransition('flagged','pending')).toBe(true)
  })
  it('false otherwise', () => {
    expect(isRevertingTransition('pending','acknowledged')).toBe(false)
    expect(isRevertingTransition('needs_review','cancelled')).toBe(false)
    expect(isRevertingTransition('back_to_duty','approved_back_to_duty')).toBe(false)
  })
  it('reverts flagged on every exit that un-applies (cancel/withdraw/pending)', () => {
    expect(isRevertingTransition('flagged','cancelled')).toBe(true)
    expect(isRevertingTransition('flagged','withdrawn')).toBe(true)
    expect(isRevertingTransition('flagged','pending')).toBe(true)
  })
  it('does NOT revert flagged→approved_back_to_duty (forward RBTD approve, not an un-apply)', () => {
    expect(isRevertingTransition('flagged','approved_back_to_duty')).toBe(false)
  })
})

describe('acknowledged ↔ flagged is a LATERAL move (neither applies nor reverts)', () => {
  // transitionMovement only writes employees.status inside the isApplyingTransition
  // block and the isRevertingTransition block. Asserting BOTH are false for these
  // two edges proves the funnel provably leaves employees.status — and the
  // applied_to_status / prior_status / prior_detachment_id snapshot — untouched
  // when switching between the two applied review states.
  it('acknowledged → flagged touches neither apply nor revert', () => {
    expect(isApplyingTransition('acknowledged', 'flagged')).toBe(false)
    expect(isRevertingTransition('acknowledged', 'flagged')).toBe(false)
  })
  it('flagged → acknowledged touches neither apply nor revert', () => {
    expect(isApplyingTransition('flagged', 'acknowledged')).toBe(false)
    expect(isRevertingTransition('flagged', 'acknowledged')).toBe(false)
  })
})
