// lib/dashboard/activity/__tests__/drawer-helpers.test.ts
import { describe, it, expect } from 'vitest'
import { shouldRefetchOnOpen, isNewSince, DRAWER_STALE_MS } from '../drawer-helpers'

describe('shouldRefetchOnOpen', () => {
  const now = 1_750_000_000_000
  it('refetches when never fetched', () => {
    expect(shouldRefetchOnOpen(null, now, 0)).toBe(true)
  })
  it('refetches when realtime events arrived (badge > 0)', () => {
    expect(shouldRefetchOnOpen(now - 1_000, now, 3)).toBe(true)
  })
  it('refetches when last fetch is stale', () => {
    expect(shouldRefetchOnOpen(now - DRAWER_STALE_MS - 1, now, 0)).toBe(true)
  })
  it('does NOT refetch when fresh and no new events', () => {
    expect(shouldRefetchOnOpen(now - 1_000, now, 0)).toBe(false)
  })
  it('boundary: exactly DRAWER_STALE_MS old is still fresh', () => {
    expect(shouldRefetchOnOpen(now - DRAWER_STALE_MS, now, 0)).toBe(false)
  })
})

describe('isNewSince', () => {
  it('true when event is after lastSeen', () => {
    expect(isNewSince('2026-06-11T10:00:00Z', '2026-06-11T09:00:00Z')).toBe(true)
  })
  it('false when event is before lastSeen', () => {
    expect(isNewSince('2026-06-11T08:00:00Z', '2026-06-11T09:00:00Z')).toBe(false)
  })
  it('false when equal to lastSeen', () => {
    expect(isNewSince('2026-06-11T09:00:00Z', '2026-06-11T09:00:00Z')).toBe(false)
  })
  it('false when lastSeen is null (first visit — nothing highlighted)', () => {
    expect(isNewSince('2026-06-11T10:00:00Z', null)).toBe(false)
  })
  it('false on unparseable input', () => {
    expect(isNewSince('garbage', '2026-06-11T09:00:00Z')).toBe(false)
    expect(isNewSince('2026-06-11T10:00:00Z', 'garbage')).toBe(false)
  })
})
