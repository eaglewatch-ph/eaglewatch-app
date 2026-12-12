import { describe, it, expect } from 'vitest'
import { deriveCaseStatus, diffDaysPHT } from './case-status'

describe('diffDaysPHT', () => {
  it('counts whole days between two YYYY-MM-DD strings', () => {
    expect(diffDaysPHT('2026-06-01', '2026-06-04')).toBe(3)
    expect(diffDaysPHT('2026-06-04', '2026-06-04')).toBe(0)
  })
  it('derives the PHT calendar date from an ISO timestamp before diffing', () => {
    // 2026-06-03T17:00:00Z = 2026-06-04 01:00 PHT -> PHT date 2026-06-04
    expect(diffDaysPHT('2026-06-03T17:00:00Z', '2026-06-06')).toBe(2)
  })
})

describe('deriveCaseStatus', () => {
  const today = '2026-06-10'

  it('returns for_ias_filing when no IAS exists', () => {
    expect(deriveCaseStatus({ hasIas: false, voidedAt: null, actionTaken: null, filedAt: null, today }))
      .toEqual({ kind: 'for_ias_filing' })
  })

  it('returns voided when the IAS is voided (even if actioned)', () => {
    expect(deriveCaseStatus({ hasIas: true, voidedAt: '2026-06-05T00:00:00Z', actionTaken: 'warning', filedAt: '2026-06-01T00:00:00Z', today }))
      .toEqual({ kind: 'voided' })
  })

  it('returns actioned with the action label when action_taken is filled', () => {
    expect(deriveCaseStatus({ hasIas: true, voidedAt: null, actionTaken: 'suspension', filedAt: '2026-06-01T00:00:00Z', today }))
      .toEqual({ kind: 'actioned', action: 'suspension' })
  })

  it('returns needs_action with days; not stalled at exactly 2 days', () => {
    // filed 2026-06-08 PHT, today 2026-06-10 -> 2 days, NOT stalled (threshold is strict >)
    expect(deriveCaseStatus({ hasIas: true, voidedAt: null, actionTaken: null, filedAt: '2026-06-08T01:00:00Z', today }))
      .toEqual({ kind: 'needs_action', days: 2, stalled: false })
  })

  it('returns needs_action stalled when filed more than 2 days ago', () => {
    // filed 2026-06-06 -> 4 days ago, stalled
    expect(deriveCaseStatus({ hasIas: true, voidedAt: null, actionTaken: null, filedAt: '2026-06-06T01:00:00Z', today }))
      .toEqual({ kind: 'needs_action', days: 4, stalled: true })
  })

  it('treats empty-string action_taken as no action', () => {
    expect(deriveCaseStatus({ hasIas: true, voidedAt: null, actionTaken: '', filedAt: '2026-06-06T01:00:00Z', today }).kind)
      .toBe('needs_action')
  })
})
