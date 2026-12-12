import { describe, it, expect } from 'vitest'
import { orderPair, validateDismissal } from '../dismiss-validation'
import type { DetachmentNameCandidate } from '@/lib/detachments/similar-names'

const PIN = { latitude: 17.6272422, longitude: 121.7326898 }
const d = (id: string, name: string, extra: Partial<DetachmentNameCandidate> = {}): DetachmentNameCandidate => ({
  id, name, status: 'single_post', city: null, client_id: 'ps', latitude: null, longitude: null, ...extra,
})

describe('orderPair', () => {
  it('puts the lower id first', () => {
    expect(orderPair('b', 'a')).toEqual(['a', 'b'])
    expect(orderPair('a', 'b')).toEqual(['a', 'b'])
  })
})

describe('validateDismissal', () => {
  it('accepts a currently flagged both-active pair and returns its reason', () => {
    expect(validateDismissal(d('a', 'Store 126'), d('b', 'Store 126 Complex'))).toEqual({ ok: true, reason: 'Very similar name' })
  })
  it('accepts the extra-words-same-spot shape', () => {
    expect(validateDismissal(d('a', 'Planet Sports Robinsons Plaza Tuguegarao', PIN), d('b', 'Planet Sports Tuguegarao', PIN)).ok).toBe(true)
  })
  it('refuses a missing store', () => {
    expect(validateDismissal(null, d('b', 'X'))).toEqual({ ok: false, error: 'Store not found.' })
  })
  it('refuses the same store twice', () => {
    expect(validateDismissal(d('a', 'X'), d('a', 'X'))).toEqual({ ok: false, error: 'Pick two different stores.' })
  })
  it('refuses stores of different clients', () => {
    expect(validateDismissal(d('a', 'Store 126'), d('b', 'Store 126 Complex', { client_id: 'other' })))
      .toEqual({ ok: false, error: 'These stores belong to different clients.' })
  })
  it('refuses when either store is not active', () => {
    expect(validateDismissal(d('a', 'Store 126'), d('b', 'Store 126 Complex', { status: 'terminated' })))
      .toEqual({ ok: false, error: 'Both stores must be active.' })
  })
  it('refuses a pair the matcher no longer flags', () => {
    expect(validateDismissal(d('a', 'McDo Lagro'), d('b', 'Planet Sports Cebu')))
      .toEqual({ ok: false, error: 'This pair is no longer flagged. Refresh the page.' })
  })
})
