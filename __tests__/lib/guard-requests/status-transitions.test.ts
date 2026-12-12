import { describe, it, expect } from 'vitest'
import { isAllowedTransition } from '@/lib/guard-requests/status-transitions'

describe('isAllowedTransition', () => {
  it('allows pending → approved', () => {
    expect(isAllowedTransition('pending', 'approved')).toBe(true)
  })
  it('allows pending → flagged', () => {
    expect(isAllowedTransition('pending', 'flagged')).toBe(true)
  })
  it('allows pending → cancelled', () => {
    expect(isAllowedTransition('pending', 'cancelled')).toBe(true)
  })
  it('allows flagged → pending (resubmit)', () => {
    expect(isAllowedTransition('flagged', 'pending')).toBe(true)
  })
  it('allows flagged → cancelled', () => {
    expect(isAllowedTransition('flagged', 'cancelled')).toBe(true)
  })
  it('allows approved → cancelled (rollback path)', () => {
    expect(isAllowedTransition('approved', 'cancelled')).toBe(true)
  })
  it('allows approved → pending (undo my approval)', () => {
    expect(isAllowedTransition('approved', 'pending')).toBe(true)
  })
  it('blocks cancelled → anything (terminal)', () => {
    expect(isAllowedTransition('cancelled', 'pending')).toBe(false)
    expect(isAllowedTransition('cancelled', 'approved')).toBe(false)
    expect(isAllowedTransition('cancelled', 'flagged')).toBe(false)
  })
  it('blocks approved → flagged (undo to pending first, then flag)', () => {
    expect(isAllowedTransition('approved', 'flagged')).toBe(false)
  })
  it('blocks pending → pending (no-op)', () => {
    expect(isAllowedTransition('pending', 'pending')).toBe(false)
  })
})
