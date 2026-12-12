import { describe, it, expect } from 'vitest'
import { isDmcLocked, dmcLockedMessage } from './dmc-lock'

const T = '2026-05-16T00:00:00Z'

describe('isDmcLocked (one rule for the SA page and saveCellOverride)', () => {
  it('draft (pending, not submitted) is editable', () => {
    expect(isDmcLocked({ review_status: 'pending', submitted_at: null })).toBe(false)
  })
  it('pending + submitted is locked', () => {
    expect(isDmcLocked({ review_status: 'pending', submitted_at: T })).toBe(true)
  })
  it('approved is locked, submitted or not', () => {
    expect(isDmcLocked({ review_status: 'approved', submitted_at: T })).toBe(true)
    expect(isDmcLocked({ review_status: 'approved', submitted_at: null })).toBe(true)
  })
  it('denied is editable (matches the UI)', () => {
    expect(isDmcLocked({ review_status: 'denied', submitted_at: T })).toBe(false)
  })
  it('a missing row (no DMC yet) is editable', () => {
    expect(isDmcLocked(null)).toBe(false)
  })
  it('messages match the state', () => {
    expect(dmcLockedMessage({ review_status: 'pending', submitted_at: T })).toMatch(/withdraw/i)
    expect(dmcLockedMessage({ review_status: 'approved', submitted_at: T })).toMatch(/approved/i)
    expect(dmcLockedMessage({ review_status: 'pending', submitted_at: null })).toBeNull()
  })
})
