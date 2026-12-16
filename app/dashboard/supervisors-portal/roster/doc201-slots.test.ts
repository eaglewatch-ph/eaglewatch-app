import { describe, it, expect } from 'vitest'
import { buildDoc201Slots } from './doc201-slots'

const TODAY = '2026-07-26'

// docKey values are Doc201GridKey; the roster fetch only ever yields the
// seven imported types (no 'lesc'), which is what these fixtures mirror.
const rec = (employeeId: string, docKey: string, expiryDate: string, pendingRenewalId: string | null = null) =>
  ({ employeeId, docKey, expiryDate, pendingRenewalId }) as Parameters<typeof buildDoc201Slots>[0][number]

describe('buildDoc201Slots', () => {
  it('buckets a guard with one expired, one expiring, one ok doc', () => {
    const out = buildDoc201Slots([
      rec('g1', 'nbi_clearance', '2026-03-06'),   // expired, 142d
      rec('g1', 'drug_test', '2026-08-07'),        // expiring, 12d
      rec('g1', 'neuro_psych', '2027-01-01'),      // ok
    ], TODAY)
    const g = out.get('g1')!
    expect(g.expired.map((d) => d.key)).toEqual(['nbi_clearance'])
    expect(g.expired[0].daysOverdue).toBe(142)
    expect(g.expiring.map((d) => d.dueLabel)).toEqual(['in 12d'])
    expect(g.ok).toEqual([{ key: 'neuro_psych', expiry: '2027-01-01' }])
  })

  it('reports the types with no record at all as missing', () => {
    const out = buildDoc201Slots([rec('g1', 'nbi_clearance', '2027-01-01')], TODAY)
    expect(out.get('g1')!.missing.sort()).toEqual(
      ['barangay_clearance', 'chest_xray', 'drug_test', 'medical_cert', 'neuro_psych', 'police_clearance', 'training_sbr'],
    )
  })

  it('reports no missing types for a complete file', () => {
    const out = buildDoc201Slots([
      rec('g1', 'neuro_psych', '2027-01-01'),
      rec('g1', 'drug_test', '2027-01-01'),
      rec('g1', 'nbi_clearance', '2027-01-01'),
      rec('g1', 'barangay_clearance', '2027-01-01'),
      rec('g1', 'police_clearance', '2027-01-01'),
      rec('g1', 'medical_cert', '2027-01-01'),
      rec('g1', 'chest_xray', '2027-01-01'),
      rec('g1', 'training_sbr', '2027-01-01'),
    ], TODAY)
    expect(out.get('g1')!.missing).toEqual([])
  })

  it('soonestDays is the nearest NOT-YET-LAPSED expiry across all types', () => {
    const out = buildDoc201Slots([
      rec('g1', 'nbi_clearance', '2026-01-01'),  // expired — must be ignored
      rec('g1', 'drug_test', '2026-10-24'),       // ok (90d out) — beyond the 30d window
      rec('g1', 'neuro_psych', '2026-08-07'),     // expiring, 12d
    ], TODAY)
    expect(out.get('g1')!.soonestDays).toBe(12)
  })

  it('soonestDays spans BEYOND the 30-day window when nothing is closer', () => {
    const out = buildDoc201Slots([rec('g1', 'drug_test', '2026-10-24')], TODAY)
    expect(out.get('g1')!.soonestDays).toBe(90)
  })

  it('soonestDays is null when every doc has already lapsed', () => {
    const out = buildDoc201Slots([rec('g1', 'nbi_clearance', '2026-01-01')], TODAY)
    expect(out.get('g1')!.soonestDays).toBeNull()
  })

  it('sorts expired most-overdue-first and expiring soonest-first', () => {
    const out = buildDoc201Slots([
      rec('g1', 'nbi_clearance', '2026-06-26'),    // 30d overdue
      rec('g1', 'police_clearance', '2026-01-01'), // 206d overdue
      rec('g1', 'drug_test', '2026-08-20'),        // in 25d
      rec('g1', 'neuro_psych', '2026-08-01'),      // in 6d
    ], TODAY)
    const g = out.get('g1')!
    expect(g.expired.map((d) => d.daysOverdue)).toEqual([206, 30])
    expect(g.expiring.map((d) => d.daysLeft)).toEqual([6, 25])
  })

  it('keeps guards separate', () => {
    const out = buildDoc201Slots([
      rec('g1', 'nbi_clearance', '2026-01-01'),
      rec('g2', 'drug_test', '2027-01-01'),
    ], TODAY)
    expect(out.get('g1')!.expired).toHaveLength(1)
    expect(out.get('g2')!.expired).toHaveLength(0)
    expect(out.get('g2')!.ok).toHaveLength(1)
  })

  // A doc with a pending renewal submission is genuinely on file (not
  // missing) but is not chased — it lands in `pending` instead, so it must
  // not also show up as a plain `ok` date, an `expired`/`expiring` line, or
  // drive `soonestDays`.
  describe('pending renewal (pendingRenewalId set)', () => {
    it('lands in `pending`, and is neither missing nor ok', () => {
      const out = buildDoc201Slots([
        rec('g1', 'nbi_clearance', '2027-01-01', 'sub-1'), // ok-dated but pending
      ], TODAY)
      const g = out.get('g1')!
      expect(g.ok).toEqual([])
      expect(g.pending).toEqual(['nbi_clearance'])
      expect(g.missing.sort()).toEqual(
        ['barangay_clearance', 'chest_xray', 'drug_test', 'medical_cert', 'neuro_psych', 'police_clearance', 'training_sbr'],
      )
    })

    it('an expired doc with a pending renewal is excluded from `expired`', () => {
      const out = buildDoc201Slots([
        rec('g1', 'nbi_clearance', '2026-01-01', 'sub-1'), // lapsed, but pending
      ], TODAY)
      const g = out.get('g1')!
      expect(g.expired).toEqual([])
      expect(g.pending).toEqual(['nbi_clearance'])
      expect(g.missing).not.toContain('nbi_clearance')
    })

    it('returns `pending` in canonical doc order, deduped across repeat records', () => {
      const out = buildDoc201Slots([
        rec('g1', 'police_clearance', '2026-09-01', 'sub-1'),
        rec('g1', 'neuro_psych', '2026-09-01', 'sub-2'),
        rec('g1', 'police_clearance', '2026-11-01', 'sub-3'), // same type, second submission
      ], TODAY)
      expect(out.get('g1')!.pending).toEqual(['neuro_psych', 'police_clearance'])
    })

    it('does not drive soonestDays even when it is the nearest upcoming expiry', () => {
      const out = buildDoc201Slots([
        rec('g1', 'nbi_clearance', '2026-07-27', 'sub-1'), // 1d out, but pending
        rec('g1', 'drug_test', '2026-10-24'),               // 90d out, not pending
      ], TODAY)
      expect(out.get('g1')!.soonestDays).toBe(90)
    })

    it('a non-pending record for the same doc type still counts normally', () => {
      const out = buildDoc201Slots([
        rec('g1', 'nbi_clearance', '2026-08-07'), // expiring, not pending
      ], TODAY)
      const g = out.get('g1')!
      expect(g.expiring.map((d) => d.key)).toEqual(['nbi_clearance'])
      expect(g.pending).toEqual([])
      expect(g.missing).not.toContain('nbi_clearance')
    })
  })
})
