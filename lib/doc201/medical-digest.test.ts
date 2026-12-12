import { describe, it, expect } from 'vitest'
import { buildMedicalDigest, type MedicalDigestInput } from './medical-digest'

const base: MedicalDigestInput = {
  thisMonth: '2026-08',
  nextMonth: '2026-09',
  overdue: { total: 1304, perType: { chest_xray: 1191, medical_cert: 113 } },
  dueThisMonth: { total: 364, perType: { chest_xray: 138, medical_cert: 226 } },
  dueNextMonth: { total: 300, perType: { chest_xray: 120, medical_cert: 180 } },
  topDetachments: [
    { detachmentId: 'd1', detachmentName: 'HTI Panel', count: 90 },
    { detachmentId: 'd2', detachmentName: 'UP TechnoHub', count: 61 },
  ],
  pendingRenewals: { total: 12, selfSubmitted: 5 },
  typeIdByKey: { medical_cert: 'ape-id', chest_xray: 'cxr-id' },
  // Both medical columns current with the newest import (the happy path).
  medicalBasis: [
    { key: 'medical_cert', label: 'APE', asOf: '2026-08-12', fileDate: '2026-08-12', dataAsOf: '2026-08-12', dataLagDays: 0, lagDays: 0, lagging: false, droppedFrom: 0 },
    { key: 'chest_xray', label: 'Chest PA', asOf: '2026-08-12', fileDate: '2026-08-12', dataAsOf: '2026-08-12', dataLagDays: 0, lagDays: 0, lagging: false, droppedFrom: 0 },
  ],
  newestAsOf: '2026-08-12',
}

/** The real 2026-08-13 state: the 08-12 export dropped both medical columns. */
const FROZEN: MedicalDigestInput['medicalBasis'] = [
  { key: 'medical_cert', label: 'APE', asOf: '2026-08-05', fileDate: '2026-08-05', dataAsOf: '2026-08-05', dataLagDays: 7, lagDays: 7, lagging: true, droppedFrom: 1 },
  { key: 'chest_xray', label: 'Chest PA', asOf: '2026-08-05', fileDate: '2026-08-05', dataAsOf: '2026-08-05', dataLagDays: 7, lagDays: 7, lagging: true, droppedFrom: 1 },
]

describe('buildMedicalDigest', () => {
  it('returns null when there is nothing at all to report', () => {
    expect(buildMedicalDigest({
      ...base,
      overdue: { total: 0, perType: {} },
      dueThisMonth: { total: 0, perType: {} },
      dueNextMonth: { total: 0, perType: {} },
      topDetachments: [],
      pendingRenewals: { total: 0, selfSubmitted: 0 },
    })).toBeNull()
  })

  it('titles with the overdue total and the current month', () => {
    const d = buildMedicalDigest(base)!
    expect(d.title).toBe('Medical 201: 1,304 overdue · 364 due in August')
  })

  it('lists overdue, this month and next month per type', () => {
    const b = buildMedicalDigest(base)!.body
    expect(b).toContain('Overdue: Chest PA 1,191, APE 113')
    expect(b).toContain('Due in August: APE 226, Chest PA 138')
    expect(b).toContain('Due in September: APE 180, Chest PA 120')
  })

  it('names the top detachments with counts, disambiguated as document counts (not headcount)', () => {
    expect(buildMedicalDigest(base)!.body)
      .toContain('Heaviest sites (overdue + due this month, by document): HTI Panel 90, UP TechnoHub 61.')
  })

  it('reports the pending-review queue and the self-submitted share', () => {
    expect(buildMedicalDigest(base)!.body)
      .toContain('12 medical renewal submissions awaiting review (5 self-submitted by guards)')
  })

  it('drops the self-submitted clause when none were self-filed', () => {
    const b = buildMedicalDigest({ ...base, pendingRenewals: { total: 3, selfSubmitted: 0 } })!.body
    expect(b).toContain('3 medical renewal submissions awaiting review')
    expect(b).not.toContain('self-submitted')
  })

  it('links the calendar and both clinic-batch months', () => {
    const b = buildMedicalDigest(base)!.body
    expect(b).toContain('/dashboard/admin/deployment/expiring-files?tab=overview')
    expect(b).toContain('/dashboard/admin/deployment/expiring-files/clinic-batch/pdf?month=2026-08')
    expect(b).toContain('/dashboard/admin/deployment/expiring-files/clinic-batch/pdf?month=2026-09')
  })

  it('states the basis import when both medical types are current', () => {
    expect(buildMedicalDigest(base)!.body)
      .toContain('Basis: APE and Chest PA as of Aug 12, 2026.')
  })

  it('says which export dropped the columns and how far behind the numbers are', () => {
    const b = buildMedicalDigest({ ...base, medicalBasis: FROZEN })!.body
    expect(b).toContain(
      'Basis: APE and Chest PA as of Aug 5, 2026 — the newest 201 list ' +
      '(Aug 12, 2026) did not carry the APE and Chest PA columns, so these counts are 7 days behind.',
    )
  })

  it('names both dates when only one medical column was dropped', () => {
    const b = buildMedicalDigest({
      ...base,
      medicalBasis: [FROZEN[0], { ...base.medicalBasis[1] }],
    })!.body
    expect(b).toContain('Basis: APE as of Aug 5, 2026; Chest PA as of Aug 12, 2026')
    expect(b).toContain('did not carry the APE column, so those counts are 7 days behind.')
  })

  it('degrades to a plain statement before the first import', () => {
    expect(buildMedicalDigest({ ...base, medicalBasis: FROZEN, newestAsOf: null })!.body)
      .toContain('Basis: no 201 list has been imported yet.')
  })

  it('says nothing about basis when freshness is unavailable', () => {
    expect(buildMedicalDigest({ ...base, medicalBasis: [] })!.body).not.toContain('Basis:')
  })

  it('fires on a pending-review queue alone', () => {
    const d = buildMedicalDigest({
      ...base,
      overdue: { total: 0, perType: {} },
      dueThisMonth: { total: 0, perType: {} },
      dueNextMonth: { total: 0, perType: {} },
      topDetachments: [],
    })
    expect(d).not.toBeNull()
    expect(d!.title).toBe('Medical 201: 0 overdue · 0 due in August')
  })
})
