import { describe, it, expect } from 'vitest'
import { summarizeMedical, EMPTY_MEDICAL } from './profile-facts-types'
import type { GuardDoc201Record } from '@/lib/doc201/guard-summary'

// Fixed "today" so the day-math is deterministic. DOC201's expiring window is
// 60 days (DOC201_EXPIRING_WINDOW_DAYS), which these dates straddle.
const TODAY = '2026-08-06'

const rec = (
  docKey: GuardDoc201Record['docKey'],
  expiryDate: string,
  pendingRenewalId: string | null = null,
): GuardDoc201Record => ({ docKey, expiryDate, pendingRenewalId })

describe('summarizeMedical', () => {
  it('reports "no records" when the guard has never been screened', () => {
    // The row must not claim a clearance the 201 file does not support.
    expect(summarizeMedical([], TODAY)).toEqual(EMPTY_MEDICAL)
    expect(summarizeMedical([], TODAY).state).toBe('none')
  })

  it('reads ok and names the docs when both are comfortably valid', () => {
    const out = summarizeMedical(
      [rec('medical_cert', '2027-01-01'), rec('chest_xray', '2027-02-01')],
      TODAY,
    )
    expect(out.state).toBe('ok')
    expect(out.onFile).toBe(2)
    // Named, not a bare "Valid" — with one doc missing that would overstate it.
    expect(out.summary).toBe('Valid — APE, Chest PA')
  })

  it('flags expiring when a doc falls inside the window', () => {
    const out = summarizeMedical([rec('medical_cert', '2026-08-20')], TODAY)
    expect(out.state).toBe('expiring')
    expect(out.summary).toContain('APE')
  })

  it('lets expired outrank expiring — the row is a chase signal', () => {
    const out = summarizeMedical(
      [rec('chest_xray', '2026-08-20'), rec('medical_cert', '2026-07-01')],
      TODAY,
    )
    expect(out.state).toBe('expired')
    // Only the expired line is shown; the expiring one must not dilute it.
    expect(out.summary).toContain('APE')
    expect(out.summary).not.toContain('Chest PA')
    // onFile still counts every record, not just the failing ones.
    expect(out.onFile).toBe(2)
  })

  it('ignores a doc whose renewal is already filed and awaiting verification', () => {
    // Same exclusion buildGuardDoc201Summary applies everywhere else — chasing
    // a supervisor for something they already submitted is the bug this avoids.
    const out = summarizeMedical(
      [rec('medical_cert', '2026-07-01', 'renewal-1'), rec('chest_xray', '2027-02-01')],
      TODAY,
    )
    expect(out.state).toBe('ok')
    expect(out.summary).toBe('Valid — APE, Chest PA')
  })
})
