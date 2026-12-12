import { describe, it, expect } from 'vitest'
import { summarizeCoverupPay, COVERUP_PAY_LABELS } from '@/lib/sa-payroll/coverup-reviews'

describe('summarizeCoverupPay', () => {
  const reviews = new Map([
    ['d1', { payStatus: 'needs_adjustment' as const, notes: null }],
    ['d2', { payStatus: 'resolved' as const, notes: 'paid 06-30' }],
  ])
  it('counts per status; unreviewed cover-ups default to via_guard_payroll', () => {
    expect(summarizeCoverupPay(['d1', 'd2', 'd3'], reviews)).toEqual({
      via_guard_payroll: 1, needs_adjustment: 1, resolved: 1,
    })
  })
  it('empty cover-up list → all zeroes', () => {
    expect(summarizeCoverupPay([], reviews)).toEqual({
      via_guard_payroll: 0, needs_adjustment: 0, resolved: 0,
    })
  })
})

describe('COVERUP_PAY_LABELS', () => {
  it('labels every status', () => {
    expect(Object.keys(COVERUP_PAY_LABELS).sort()).toEqual(
      ['needs_adjustment', 'resolved', 'via_guard_payroll'],
    )
  })
})
