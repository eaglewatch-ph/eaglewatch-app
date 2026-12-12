import { describe, it, expect } from 'vitest'
import { isAwaitingCloseout, deriveAugmentationState } from '../derived'

describe('awaiting-closeout derived state', () => {
  const today = '2026-07-27'
  it('approved + ended + not completed = awaiting closeout', () => {
    expect(isAwaitingCloseout({ review_status: 'approved', end_date: '2026-07-26', completed_at: null }, today)).toBe(true)
  })
  it('approved but still in range = active, not awaiting', () => {
    expect(isAwaitingCloseout({ review_status: 'approved', end_date: '2026-07-30', completed_at: null }, today)).toBe(false)
  })
  it('completed = not awaiting', () => {
    expect(isAwaitingCloseout({ review_status: 'approved', end_date: '2026-07-26', completed_at: '2026-07-27T01:00:00Z' }, today)).toBe(false)
  })
  it('deriveAugmentationState returns the shell status id', () => {
    expect(deriveAugmentationState({ review_status: 'approved', end_date: '2026-07-26', completed_at: null }, today)).toBe('awaiting_closeout')
    expect(deriveAugmentationState({ review_status: 'approved', end_date: '2026-07-30', completed_at: null }, today)).toBe('active')
    expect(deriveAugmentationState({ review_status: 'pending', end_date: '2026-07-30', completed_at: null }, today)).toBe('pending')
  })
})
