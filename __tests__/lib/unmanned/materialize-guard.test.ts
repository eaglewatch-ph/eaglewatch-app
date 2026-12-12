import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import {
  isRecentlyMaterialized,
  markMaterialized,
  __resetMaterializeGuard,
} from '@/lib/unmanned/materialize-guard'

describe('materialize-guard', () => {
  beforeEach(() => {
    __resetMaterializeGuard()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns false for a key that has never been marked', () => {
    expect(isRecentlyMaterialized('det1,det2|2026-06-08|2026-06-15')).toBe(false)
  })

  it('returns true immediately after markMaterialized', () => {
    const key = 'det1,det2|2026-06-08|2026-06-15'
    markMaterialized(key)
    expect(isRecentlyMaterialized(key)).toBe(true)
  })

  it('returns false after TTL (60 s) has elapsed', () => {
    const key = 'det1|2026-06-08|2026-06-15'
    markMaterialized(key)
    expect(isRecentlyMaterialized(key)).toBe(true)
    // Advance past the 60-second TTL
    vi.advanceTimersByTime(60_001)
    expect(isRecentlyMaterialized(key)).toBe(false)
  })

  it('still returns true just before TTL boundary', () => {
    const key = 'det1|2026-06-08|2026-06-15'
    markMaterialized(key)
    vi.advanceTimersByTime(59_999)
    expect(isRecentlyMaterialized(key)).toBe(true)
  })

  it('two different keys are independent', () => {
    const keyA = 'det1|2026-06-08|2026-06-15'
    const keyB = 'det2|2026-06-08|2026-06-15'
    markMaterialized(keyA)
    expect(isRecentlyMaterialized(keyA)).toBe(true)
    expect(isRecentlyMaterialized(keyB)).toBe(false)
  })

  it('__resetMaterializeGuard clears all keys', () => {
    const key = 'det1|2026-06-08|2026-06-15'
    markMaterialized(key)
    expect(isRecentlyMaterialized(key)).toBe(true)
    __resetMaterializeGuard()
    expect(isRecentlyMaterialized(key)).toBe(false)
  })

  it('marking the same key twice refreshes the TTL window', () => {
    const key = 'det1|2026-06-08|2026-06-15'
    markMaterialized(key)
    vi.advanceTimersByTime(50_000)
    // Re-mark at t=50s
    markMaterialized(key)
    // Advance another 30s (total 80s from first mark, but only 30s from second)
    vi.advanceTimersByTime(30_000)
    // Should still be within the 60s TTL from the second mark
    expect(isRecentlyMaterialized(key)).toBe(true)
    // Advance past the second mark's TTL
    vi.advanceTimersByTime(31_000)
    expect(isRecentlyMaterialized(key)).toBe(false)
  })
})
