import { describe, it, expect } from 'vitest'
import { timelineVisibleFields } from './timeline-fields'

describe('timelineVisibleFields', () => {
  it('drops review_status by default (owned by the Status History strip)', () => {
    expect(timelineVisibleFields(['review_status', 'reviewer_notes'])).toEqual(['reviewer_notes'])
  })
  it('keeps review_status when the strip has no rows (pre-2026-05-20 movements)', () => {
    expect(timelineVisibleFields(['review_status', 'reviewer_notes'], { includeReviewStatus: true }))
      .toEqual(['review_status', 'reviewer_notes'])
  })
  it('drops the bookkeeping fields (updated_at, edited_by, applied_seq, rev) regardless', () => {
    expect(timelineVisibleFields(['updated_at', 'edited_by', 'notes'])).toEqual(['notes'])
    expect(timelineVisibleFields(['applied_seq', 'applied_to_status'])).toEqual(['applied_to_status'])
    // rev (#256) moves on every write: a notice-worker claim (claim + claimed_at + rev) must leave nothing to show, an edit must not gain a 'rev' line
    expect(timelineVisibleFields(['discipline_notice_claim', 'discipline_notice_claimed_at', 'rev'])).toEqual([])
    expect(timelineVisibleFields(['notes', 'rev'])).toEqual(['notes'])
    expect(timelineVisibleFields(['updated_at', 'edited_by', 'notes'], { includeReviewStatus: true })).toEqual(['notes'])
  })
  it('drops the discipline-notice outbox columns (a delivery stamp is not a timeline event)', () => {
    expect(timelineVisibleFields(['discipline_notice_sent_at', 'discipline_notice_claim', 'discipline_notice_claimed_at', 'discipline_notice_attempts', 'discipline_notice_next_attempt_at', 'notes'])).toEqual(['notes'])
  })
  it('returns [] when only suppressed fields changed', () => {
    expect(timelineVisibleFields(['review_status', 'updated_at'])).toEqual([])
  })
  it('passes through unsuppressed fields in order', () => {
    expect(timelineVisibleFields(['effective_date', 'detachment_id'])).toEqual(['effective_date', 'detachment_id'])
  })
  it('handles null/undefined', () => {
    expect(timelineVisibleFields(null)).toEqual([])
    expect(timelineVisibleFields(undefined)).toEqual([])
  })
})
