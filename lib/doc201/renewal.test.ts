import { describe, it, expect } from 'vitest'
import {
  pendingKey,
  planRenewalApproval,
  decideDoc201RenewalAging,
  RENEWAL_AGING_THRESHOLD_DAYS,
  RENEWAL_AGING_RENUDGE_DAYS,
  isSelfSubmittedBy,
  renewalDateWarning,
  RENEWAL_SHORT_VALIDITY_DAYS,
  plusYearsIso,
  normalizeCorrectedNumber,
  RENEWAL_MAX_NUMBER_LENGTH,
  checkReopenEligibility,
  renewalIssueDateProblem,
} from '@/lib/doc201/renewal'

describe('pendingKey', () => {
  it('joins employee and grid key', () => {
    expect(pendingKey('emp-1', 'nbi_clearance')).toBe('emp-1:nbi_clearance')
  })
})

describe('planRenewalApproval', () => {
  const base = { proposedExpiry: '2027-01-15', today: '2026-07-26', reminderDays: [60, 30, 7] }

  it('renews an expired record (future date → thresholds re-arm empty)', () => {
    const p = planRenewalApproval({ ...base, currentExpiry: '2026-03-01' })
    expect(p).toEqual({ action: 'write', eventKind: 'renewed', remindedThresholds: [] })
  })

  it('creates when no dated record existed (stub or missing)', () => {
    const p = planRenewalApproval({ ...base, currentExpiry: null })
    expect(p.action).toBe('write')
    if (p.action === 'write') expect(p.eventKind).toBe('new_record')
  })

  it('never moves a date backwards: current >= proposed → already_current', () => {
    expect(planRenewalApproval({ ...base, currentExpiry: '2027-01-15' })).toEqual({ action: 'already_current' })
    expect(planRenewalApproval({ ...base, currentExpiry: '2027-06-01' })).toEqual({ action: 'already_current' })
  })

  it('pre-stamps crossed tiers when the proposed date is already near', () => {
    // proposed 2026-08-10 is 15 days out from 2026-07-26 → tiers 60 and 30 already crossed
    const p = planRenewalApproval({ ...base, proposedExpiry: '2026-08-10', currentExpiry: '2026-03-01' })
    if (p.action === 'write') expect([...p.remindedThresholds].sort((a, b) => b - a)).toEqual([60, 30])
    else throw new Error('expected write')
  })
})

describe('decideDoc201RenewalAging', () => {
  it('no pending → fresh', () => {
    expect(decideDoc201RenewalAging({ oldestPendingSubmittedOn: null, pendingCount: 0, lastNudgeDate: '', today: '2026-07-26' }))
      .toEqual({ kind: 'fresh' })
  })
  it('oldest exactly at threshold (3d) is still fresh', () => {
    expect(decideDoc201RenewalAging({ oldestPendingSubmittedOn: '2026-07-23', pendingCount: 2, lastNudgeDate: '', today: '2026-07-26' }))
      .toEqual({ kind: 'fresh' })
  })
  it('oldest over threshold nudges with day count', () => {
    expect(decideDoc201RenewalAging({ oldestPendingSubmittedOn: '2026-07-20', pendingCount: 4, lastNudgeDate: '', today: '2026-07-26' }))
      .toEqual({ kind: 'nudge', oldestDays: 6, pendingCount: 4 })
  })
  it('re-nudge window (7d) suppresses', () => {
    expect(decideDoc201RenewalAging({ oldestPendingSubmittedOn: '2026-07-10', pendingCount: 1, lastNudgeDate: '2026-07-24', today: '2026-07-26' }))
      .toEqual({ kind: 'skip_renudge' })
  })
  it('cursor exactly RENUDGE_DAYS ago re-nudges', () => {
    const d = decideDoc201RenewalAging({ oldestPendingSubmittedOn: '2026-07-01', pendingCount: 1, lastNudgeDate: '2026-07-19', today: '2026-07-26' })
    expect(d.kind).toBe('nudge')
  })
  it('constants are 3 and 7', () => {
    expect(RENEWAL_AGING_THRESHOLD_DAYS).toBe(3)
    expect(RENEWAL_AGING_RENUDGE_DAYS).toBe(7)
  })
})

describe('isSelfSubmittedBy', () => {
  const emp = { userId: 'u1', linkedUserIds: ['u2', 'u3'] }
  it('matches the primary user_id', () => {
    expect(isSelfSubmittedBy('u1', emp)).toBe(true)
  })
  it('matches a linked user id (multi-login guard)', () => {
    expect(isSelfSubmittedBy('u3', emp)).toBe(true)
  })
  it('rejects an unrelated submitter (supervisor)', () => {
    expect(isSelfSubmittedBy('sup-9', emp)).toBe(false)
  })
  it('tolerates null submitter and null link arrays', () => {
    expect(isSelfSubmittedBy(null, emp)).toBe(false)
    expect(isSelfSubmittedBy('u1', { userId: null, linkedUserIds: null })).toBe(false)
  })
})

describe('renewalDateWarning', () => {
  const today = '2026-08-18'

  it('is silent on an ordinary one-year renewal', () => {
    expect(renewalDateWarning({ proposedExpiry: '2027-08-18', currentExpiry: '2026-03-01', today })).toBeNull()
  })

  it('warns on the date input\'s own minimum (the observed defect: tomorrow)', () => {
    const w = renewalDateWarning({ proposedExpiry: '2026-08-19', currentExpiry: '2026-03-01', today })
    expect(w?.kind).toBe('very_soon')
    expect(w?.days).toBe(1)
    expect(w?.message).toContain('tomorrow')
  })

  it('warns just inside the threshold and stays silent just outside it', () => {
    const inside = renewalDateWarning({ proposedExpiry: '2026-10-17', currentExpiry: null, today }) // +60
    const outside = renewalDateWarning({ proposedExpiry: '2026-10-18', currentExpiry: null, today }) // +61
    expect(inside?.kind).toBe('very_soon')
    expect(inside?.days).toBe(RENEWAL_SHORT_VALIDITY_DAYS)
    expect(outside).toBeNull()
  })

  it('warns when the date does not extend the expiry on file, even if far out', () => {
    const w = renewalDateWarning({ proposedExpiry: '2028-01-01', currentExpiry: '2029-01-01', today })
    expect(w?.kind).toBe('not_later')
  })

  it('prefers not_later over very_soon when both apply', () => {
    const w = renewalDateWarning({ proposedExpiry: '2026-08-19', currentExpiry: '2026-12-31', today })
    expect(w?.kind).toBe('not_later')
  })

  it('an equal date is not an extension', () => {
    expect(renewalDateWarning({ proposedExpiry: '2027-01-01', currentExpiry: '2027-01-01', today })?.kind).toBe('not_later')
  })

  it('says nothing while the date is still being typed', () => {
    for (const partial of ['', '2026', '2026-08', 'not-a-date']) {
      expect(renewalDateWarning({ proposedExpiry: partial, currentExpiry: null, today })).toBeNull()
    }
  })

  it('a guard with no dated record still gets the short-validity warning', () => {
    expect(renewalDateWarning({ proposedExpiry: '2026-08-25', currentExpiry: null, today })?.kind).toBe('very_soon')
  })
})

describe('plusYearsIso', () => {
  it('adds plain calendar years, same month and day', () => {
    expect(plusYearsIso('2026-03-12', 1)).toBe('2027-03-12')
    expect(plusYearsIso('2026-03-12', 2)).toBe('2028-03-12')
    expect(plusYearsIso('2026-03-12', 3)).toBe('2029-03-12')
  })

  it('clamps 29 Feb onto 28 Feb when the target year is not a leap year', () => {
    expect(plusYearsIso('2028-02-29', 1)).toBe('2029-02-28')
  })

  it('keeps 29 Feb when the target year IS a leap year', () => {
    expect(plusYearsIso('2028-02-29', 4)).toBe('2032-02-29')
  })

  it('keeps zero-padding on single-digit months and days', () => {
    expect(plusYearsIso('2026-01-05', 1)).toBe('2027-01-05')
  })

  it('crosses a century boundary', () => {
    expect(plusYearsIso('2099-06-30', 2)).toBe('2101-06-30')
  })

  it('returns null for anything that is not a complete date string', () => {
    for (const bad of [null, '', '2026', '2026-03', 'not-a-date']) {
      expect(plusYearsIso(bad, 1)).toBeNull()
    }
  })
})

describe('normalizeCorrectedNumber', () => {
  it('trims surrounding whitespace', () => {
    expect(normalizeCorrectedNumber('  SA-2024-118372 ')).toEqual({ ok: true, value: 'SA-2024-118372' })
  })

  it('treats blank and whitespace-only as "clear it"', () => {
    expect(normalizeCorrectedNumber('')).toEqual({ ok: true, value: null })
    expect(normalizeCorrectedNumber('   ')).toEqual({ ok: true, value: null })
    expect(normalizeCorrectedNumber(null)).toEqual({ ok: true, value: null })
  })

  it('accepts a number exactly at the length cap', () => {
    const atCap = 'X'.repeat(RENEWAL_MAX_NUMBER_LENGTH)
    expect(normalizeCorrectedNumber(atCap)).toEqual({ ok: true, value: atCap })
  })

  it('rejects a number past the length cap with an actionable message', () => {
    const res = normalizeCorrectedNumber('X'.repeat(RENEWAL_MAX_NUMBER_LENGTH + 1))
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain(String(RENEWAL_MAX_NUMBER_LENGTH))
  })

  it('measures the cap AFTER trimming', () => {
    const padded = `  ${'X'.repeat(RENEWAL_MAX_NUMBER_LENGTH)}  `
    expect(normalizeCorrectedNumber(padded).ok).toBe(true)
  })
})

describe('checkReopenEligibility', () => {
  const clean = { status: 'rejected' as const, hasNewerSubmission: false, foreignPendingMarker: false }

  it('allows a clean rejected submission with no newer resubmission and no foreign marker', () => {
    expect(checkReopenEligibility(clean)).toEqual({ ok: true })
  })

  it('refuses a non-rejected submission', () => {
    for (const status of ['pending', 'approved', 'withdrawn', 'confirmed_by_import'] as const) {
      const res = checkReopenEligibility({ ...clean, status })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error).toMatch(/only a rejected submission/i)
    }
  })

  it('refuses when a newer submission exists for the same document', () => {
    const res = checkReopenEligibility({ ...clean, hasNewerSubmission: true })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/newer submission/i)
  })

  it('refuses when another renewal already holds the pending marker', () => {
    const res = checkReopenEligibility({ ...clean, foreignPendingMarker: true })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/already awaiting review/i)
  })

  it('checks status before the other two rules (status message wins)', () => {
    const res = checkReopenEligibility({ status: 'approved', hasNewerSubmission: true, foreignPendingMarker: true })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/only a rejected submission/i)
  })
})

describe('renewalIssueDateProblem', () => {
  const today = '2026-09-11'

  it('is silent on an ordinary freshly-issued document', () => {
    expect(renewalIssueDateProblem({
      issueDate: '2026-08-17', computedExpiry: '2027-02-17', today,
    })).toBeNull()
  })

  it('says nothing until the date is complete', () => {
    expect(renewalIssueDateProblem({ issueDate: '2026-08', computedExpiry: null, today })).toBeNull()
    expect(renewalIssueDateProblem({ issueDate: '', computedExpiry: null, today })).toBeNull()
  })

  it('rejects an issue date in the future', () => {
    const p = renewalIssueDateProblem({ issueDate: '2026-09-12', computedExpiry: '2027-03-12', today })
    expect(p?.kind).toBe('future')
  })

  it('accepts an issue date of today', () => {
    expect(renewalIssueDateProblem({ issueDate: today, computedExpiry: '2027-03-11', today })).toBeNull()
  })

  // The six renewals rejected on 8-10 Sept 2026 as "date mismatch" that were
  // really spent paper: e.g. a barangay clearance issued 2025-10-23, six months.
  it('catches paper that has already run out', () => {
    const p = renewalIssueDateProblem({ issueDate: '2025-10-23', computedExpiry: '2026-04-23', today })
    expect(p?.kind).toBe('already_expired')
    expect(p && 'expiredOn' in p && p.expiredOn).toBe('2026-04-23')
  })

  it('treats an expiry of today as spent', () => {
    expect(renewalIssueDateProblem({ issueDate: '2026-03-11', computedExpiry: today, today })?.kind)
      .toBe('already_expired')
  })

  it('cannot judge expiry when the type has no validity to compute from', () => {
    expect(renewalIssueDateProblem({ issueDate: '2020-01-01', computedExpiry: null, today })).toBeNull()
  })

  it('ranks a future issue date above the expiry check', () => {
    const p = renewalIssueDateProblem({ issueDate: '2026-12-01', computedExpiry: '2026-09-01', today })
    expect(p?.kind).toBe('future')
  })
})
