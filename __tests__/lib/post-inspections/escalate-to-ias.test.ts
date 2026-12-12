import { describe, it, expect } from 'vitest'
import { SUBJECT_ROLE_BY_KIND, buildFindingIasDraft } from '@/lib/post-inspections/escalate-to-ias'
import type { FindingKind } from '@/lib/post-inspections/findings'

const ALL_KINDS: FindingKind[] = [
  'equipment', 'visitation', 'turnover', 'pattern', 'distance', 'custom', 'missed_round',
]

describe('SUBJECT_ROLE_BY_KIND', () => {
  it('covers every finding kind', () => {
    for (const k of ALL_KINDS) expect(SUBJECT_ROLE_BY_KIND[k]).toBeDefined()
  })

  it('blames the filing supervisor for filer-conduct kinds', () => {
    expect(SUBJECT_ROLE_BY_KIND.distance).toBe('filer')
    expect(SUBJECT_ROLE_BY_KIND.pattern).toBe('filer')
    expect(SUBJECT_ROLE_BY_KIND.missed_round).toBe('filer')
  })

  it('blames the guard on post for post-condition kinds', () => {
    expect(SUBJECT_ROLE_BY_KIND.equipment).toBe('guard')
    expect(SUBJECT_ROLE_BY_KIND.custom).toBe('guard')
    expect(SUBJECT_ROLE_BY_KIND.turnover).toBe('guard')
    expect(SUBJECT_ROLE_BY_KIND.visitation).toBe('guard')
  })
})

const SUBMISSION = {
  postNameSnapshot: 'P3 — Main Lobby',
  inspectionDate: '2026-08-14',
  shift: 'DS' as const,
  roundNo: 3,
  filedAt: '2026-08-14T06:31:00.000Z',
}

describe('buildFindingIasDraft', () => {
  it('builds a guard-subject draft for an equipment finding', () => {
    const d = buildFindingIasDraft({
      finding: {
        id: 'f1', kind: 'equipment', severity: 'serious',
        title: 'Flashlight : Incomplete',
        details: { question_key: 'q1', section: 'Equipment', value: 'Incomplete' },
        detachmentId: 'det1',
      },
      subject: { employeeId: 'emp1', fullName: 'Dela Cruz, Juan', role: 'guard' },
      detachmentName: 'ANE Tower',
      submission: SUBMISSION,
    })
    expect(d.guard_id).toBe('emp1')
    expect(d.detachment_id).toBe('det1')
    expect(d.deviation).toBe('Flashlight : Incomplete')
    expect(d.incident_who).toBe('Dela Cruz, Juan (guard on post)')
    expect(d.incident_what).toContain('Equipment')
    expect(d.incident_what).toContain('Incomplete')
    expect(d.incident_what).toContain('DS')
    expect(d.incident_what).toContain('round 3')
    expect(d.incident_where).toBe('ANE Tower — P3 — Main Lobby')
    expect(d.incident_when).toBe('2026-08-14T00:00:00+08:00')
    expect(d.time_observed).toBe('2026-08-14T06:31:00.000Z')
    expect(d.incident_why).toBe('[To be filled by the guard during investigation]')
  })

  it('builds a filer-subject draft for a distance finding', () => {
    const d = buildFindingIasDraft({
      finding: {
        id: 'f2', kind: 'distance', severity: 'warning',
        title: 'Filed 412m from the post',
        details: { distance_m: 412, threshold_m: 200 },
        detachmentId: 'det1',
      },
      subject: { employeeId: 'sup1', fullName: 'Santos, Maria', role: 'filer' },
      detachmentName: 'ANE Tower',
      submission: SUBMISSION,
    })
    expect(d.guard_id).toBe('sup1')
    expect(d.incident_who).toBe('Santos, Maria (inspecting supervisor)')
    expect(d.incident_what).toContain('412')
    expect(d.incident_what).toContain('200')
  })

  it('builds a missed_round draft with no submission', () => {
    const d = buildFindingIasDraft({
      finding: {
        id: 'f3', kind: 'missed_round', severity: 'warning',
        title: 'Behind on rounds — 1 of 3 filed',
        details: { eff_date: '2026-08-14', shift: 'NS', expected: 3, filed: 1, behind_by: 2 },
        detachmentId: 'det1',
      },
      subject: { employeeId: 'sup1', fullName: 'Santos, Maria', role: 'filer' },
      detachmentName: 'ANE Tower',
      submission: null,
    })
    expect(d.guard_id).toBe('sup1')
    expect(d.time_observed).toBeNull()
    expect(d.incident_where).toBe('ANE Tower')
    expect(d.incident_when).toBe('2026-08-14T00:00:00+08:00')
    expect(d.incident_what).toContain('1 of 3')
    expect(d.incident_what).toContain('NS')
  })

  it('builds a filer-subject draft for a pattern finding', () => {
    const d = buildFindingIasDraft({
      finding: {
        id: 'f4', kind: 'pattern', severity: 'warning',
        title: '4 rounds filed within 12 minutes',
        details: { count: 4, span_min: 12, shift: 'DS' },
        detachmentId: 'det1',
      },
      subject: { employeeId: 'sup1', fullName: 'Santos, Maria', role: 'filer' },
      detachmentName: 'ANE Tower',
      submission: SUBMISSION,
    })
    expect(d.incident_who).toBe('Santos, Maria (inspecting supervisor)')
    expect(d.incident_what).toContain('4')
    expect(d.incident_what).toContain('12')
  })

  it('yields a null incident_when and non-throwing fallbacks for an empty details blob', () => {
    const d = buildFindingIasDraft({
      finding: {
        id: 'f5', kind: 'missed_round', severity: 'warning',
        title: 'Behind on rounds',
        details: {},
        detachmentId: 'det1',
      },
      subject: { employeeId: 'sup1', fullName: 'Santos, Maria', role: 'filer' },
      detachmentName: 'ANE Tower',
      submission: null,
    })
    expect(d.incident_when).toBeNull()
    expect(d.incident_what).toContain('?')
  })
})
