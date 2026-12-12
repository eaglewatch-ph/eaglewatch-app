import { describe, it, expect } from 'vitest'
import { partitionRecordActionEligibility } from './bulk-eligibility'
import type { DeviationCaseRow } from './types'

const row = (over: Partial<DeviationCaseRow>): DeviationCaseRow =>
  ({ kind: 'ias', id: 'x', iasId: 'x', actionTaken: null, voidedAt: null, ...over } as DeviationCaseRow)

describe('partitionRecordActionEligibility', () => {
  it('eligible = unactioned, non-voided IAS rows', () => {
    const r = partitionRecordActionEligibility([
      row({ id: 'a', iasId: 'a' }),
      row({ id: 'b', iasId: 'b' }),
    ])
    expect(r.eligibleIasIds).toEqual(['a', 'b'])
    expect(r.hasIncompatibleKind).toBe(false)
    expect(r.eligibleCount).toBe(2)
    expect(r.totalCount).toBe(2)
  })

  it('flagged rows mark an incompatible kind and are not eligible', () => {
    const r = partitionRecordActionEligibility([row({ kind: 'flagged', id: 'f', iasId: null })])
    expect(r.hasIncompatibleKind).toBe(true)
    expect(r.eligibleIasIds).toEqual([])
  })

  it('actioned / voided IAS rows are ineligible but NOT incompatible', () => {
    const r = partitionRecordActionEligibility([
      row({ id: 'b', iasId: 'b', actionTaken: 'warning' }),
      row({ id: 'c', iasId: 'c', voidedAt: '2026-01-01' }),
    ])
    expect(r.eligibleIasIds).toEqual([])
    expect(r.hasIncompatibleKind).toBe(false)
    expect(r.eligibleCount).toBe(0)
    expect(r.totalCount).toBe(2)
  })

  it('mixed selection keeps the eligible subset and flags the incompatible kind', () => {
    const r = partitionRecordActionEligibility([
      row({ id: 'a', iasId: 'a' }),
      row({ id: 'b', iasId: 'b', actionTaken: 'suspension' }),
      row({ kind: 'flagged', id: 'f', iasId: null }),
    ])
    expect(r.eligibleIasIds).toEqual(['a'])
    expect(r.hasIncompatibleKind).toBe(true)
    expect(r.eligibleCount).toBe(1)
    expect(r.totalCount).toBe(3)
  })
})
