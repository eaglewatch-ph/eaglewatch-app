// lib/doc201/guard-summary.test.ts
import { describe, it, expect } from 'vitest'
import { buildGuardDoc201Summary, type GuardDoc201Record } from './guard-summary'

const TODAY = '2026-07-26'

const rec = (
  docKey: GuardDoc201Record['docKey'],
  expiryDate: string,
  pendingRenewalId: string | null = null,
): GuardDoc201Record => ({ docKey, expiryDate, pendingRenewalId })

describe('buildGuardDoc201Summary', () => {
  it('splits expired from expiring and ignores ok docs', () => {
    // 2026-03-06 -> 2026-07-26 is 142 days, past the 90-day humanize
    // threshold, so the detail is the compact "4m overdue" form, not a raw
    // day count (the plan's test asserted "142d overdue", which is wrong —
    // see formatDoc201Overdue in roster/doc201-lines.ts).
    const s = buildGuardDoc201Summary(
      [
        rec('nbi_clearance', '2026-03-06'),
        rec('drug_test', '2026-08-07'),
        rec('neuro_psych', '2027-01-01'),
      ],
      TODAY,
    )
    expect(s.expired).toEqual([{ label: 'NBI', detail: '4m overdue' }])
    expect(s.expiring).toEqual([{ label: 'Drug Test', detail: 'in 12d' }])
  })

  it('sorts expired most-overdue first', () => {
    const s = buildGuardDoc201Summary(
      [rec('nbi_clearance', '2026-06-26'), rec('police_clearance', '2026-01-01')],
      TODAY,
    )
    expect(s.expired.map((d) => d.label)).toEqual(['Police', 'NBI'])
  })

  it('humanizes lapses past the 90-day threshold', () => {
    const s = buildGuardDoc201Summary([rec('nbi_clearance', '2025-01-01')], TODAY)
    expect(s.expired[0].detail).toMatch(/overdue$/)
    expect(s.expired[0].detail).not.toMatch(/^\d+d /)
  })

  it('keeps the plain "Nd overdue" form inside the 90-day threshold', () => {
    // 2026-07-01 -> 2026-07-26 is 25 days, well inside the threshold.
    const s = buildGuardDoc201Summary([rec('nbi_clearance', '2026-07-01')], TODAY)
    expect(s.expired[0].detail).toBe('25d overdue')
  })

  it('returns empty arrays for a clean guard', () => {
    const s = buildGuardDoc201Summary([rec('neuro_psych', '2027-01-01')], TODAY)
    expect(s.expired).toEqual([])
    expect(s.expiring).toEqual([])
  })

  it('excludes a lapsed doc whose renewal is already pending admin verification', () => {
    // A supervisor already filed the renewal — chasing them again for the
    // same doc is exactly the false alarm this callout must avoid. Matches
    // the exclusion buildDoc201Slots applies for the roster.
    const s = buildGuardDoc201Summary([rec('nbi_clearance', '2026-03-06', 'submission-1')], TODAY)
    expect(s.expired).toEqual([])
    expect(s.expiring).toEqual([])
  })

  it('excludes only the pending doc, keeping other lapsed docs visible', () => {
    const s = buildGuardDoc201Summary(
      [
        rec('nbi_clearance', '2026-03-06', 'submission-1'), // pending — skipped
        rec('police_clearance', '2026-01-01'), // no pending renewal — kept
      ],
      TODAY,
    )
    expect(s.expired.map((d) => d.label)).toEqual(['Police'])
  })

  it('excludes an expiring-soon doc whose renewal is already pending', () => {
    const s = buildGuardDoc201Summary([rec('drug_test', '2026-08-07', 'submission-2')], TODAY)
    expect(s.expiring).toEqual([])
  })

  // LESC (employees.license_expiry_date) is the sixth pseudo-doc — the
  // filing-time callout's caller (doc201-actions.ts) now merges it in via
  // lescRecords() alongside the five record-backed types, matching every
  // other 201 surface. This function's own `docKey` type was already the
  // wider Doc201GridKey (which admits 'lesc'), so no shaper change was
  // needed here — these tests lock in that a lapsed licence is treated
  // exactly like any other lapsed doc, including the pending-renewal
  // exclusion (a security licence is a legal bar to working, so a false
  // "chase me" for one already being renewed would be worse than for the
  // other five types, not less important).
  it('surfaces a lapsed security licence (LESC) exactly like any other doc', () => {
    const s = buildGuardDoc201Summary([rec('lesc', '2026-06-01')], TODAY)
    expect(s.expired).toEqual([{ label: 'LESC', detail: '55d overdue' }])
  })

  it('excludes a lapsed LESC whose renewal is already pending admin verification', () => {
    // LESC has no pending_renewal_id column on employee_document_records —
    // doc201-actions.ts resolves this separately from
    // doc201_renewal_submissions (document_types.key='security_license')
    // and stamps it onto the synthetic lesc record before calling this
    // function, so from here the exclusion is identical to the five
    // record-backed types.
    const s = buildGuardDoc201Summary([rec('lesc', '2026-06-01', 'submission-3')], TODAY)
    expect(s.expired).toEqual([])
  })

  it('excludes only the pending LESC, keeping other lapsed docs visible', () => {
    const s = buildGuardDoc201Summary(
      [
        rec('lesc', '2026-06-01', 'submission-3'), // pending — skipped
        rec('police_clearance', '2026-01-01'), // no pending renewal — kept
      ],
      TODAY,
    )
    expect(s.expired.map((d) => d.label)).toEqual(['Police'])
  })
})
