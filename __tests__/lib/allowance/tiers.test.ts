// __tests__/lib/allowance/tiers.test.ts
import { describe, it, expect } from 'vitest'
import { resolveTierVersionPure } from '@/lib/allowance/tiers'
import type { TierRow } from '@/lib/allowance/types'

const V1: TierRow[] = [
  { version: 1, effective_from: '2024-01-01', effective_to: '2026-05-01', threshold: 4,   amount: 600,  per_guard_addl: 100 },
  { version: 1, effective_from: '2024-01-01', effective_to: '2026-05-01', threshold: 11,  amount: 2000, per_guard_addl: 100 },
]
const V2: TierRow[] = [
  { version: 2, effective_from: '2026-05-01', effective_to: null, threshold: 4,   amount: 800,  per_guard_addl: 150 },
  { version: 2, effective_from: '2026-05-01', effective_to: null, threshold: 11,  amount: 2500, per_guard_addl: 150 },
]
const ALL = [...V1, ...V2]

describe('resolveTierVersionPure', () => {
  it('returns v1 for a date in v1 range', () => {
    const tiers = resolveTierVersionPure(ALL, '2025-06-15')
    expect(tiers).toEqual(V1)
  })

  it('returns v2 for a date after v1 ends', () => {
    const tiers = resolveTierVersionPure(ALL, '2026-05-20')
    expect(tiers).toEqual(V2)
  })

  it('boundary: effective_from inclusive, effective_to exclusive', () => {
    expect(resolveTierVersionPure(ALL, '2024-01-01')).toEqual(V1)
    expect(resolveTierVersionPure(ALL, '2026-05-01')).toEqual(V2) // v1.effective_to = 2026-05-01 → v2 starts
  })

  it('returns empty array for date before any version', () => {
    expect(resolveTierVersionPure(ALL, '2023-01-01')).toEqual([])
  })
})
