// lib/employees/document-compliance-scope.test.ts
import { describe, it, expect } from 'vitest'
import {
  isFixtureGuardCode,
  isTrainingOnlyStatus,
  inDocumentComplianceScope,
  partitionComplianceScope,
  describeComplianceExclusions,
} from './document-compliance-scope'

describe('isFixtureGuardCode', () => {
  it('matches all three seeded fixture families found in prod', () => {
    // McDonald's sample stores, Planet Sports / Foot Locker, Floro shifts.
    expect(isFixtureGuardCode('TEST-G001')).toBe(true)
    expect(isFixtureGuardCode('TESTPS-G008')).toBe(true)
    expect(isFixtureGuardCode('TESTF-G003')).toBe(true)
  })

  it('does not match real guard codes, which are purely numeric', () => {
    for (const code of ['7361', '12638', '19093', '10238', '110']) {
      expect(isFixtureGuardCode(code)).toBe(false)
    }
  })

  it('treats a missing guard_code as not-a-fixture (office staff carry none)', () => {
    expect(isFixtureGuardCode(null)).toBe(false)
    expect(isFixtureGuardCode(undefined)).toBe(false)
    expect(isFixtureGuardCode('')).toBe(false)
  })

  it('is case-insensitive on the prefix', () => {
    expect(isFixtureGuardCode('test-g001')).toBe(true)
  })
})

describe('isTrainingOnlyStatus', () => {
  it('matches office_staff only', () => {
    expect(isTrainingOnlyStatus('office_staff')).toBe(true)
    expect(isTrainingOnlyStatus('on_duty')).toBe(false)
    expect(isTrainingOnlyStatus('reserve')).toBe(false)
    expect(isTrainingOnlyStatus(null)).toBe(false)
  })
})

describe('inDocumentComplianceScope', () => {
  it('keeps a real active guard', () => {
    expect(inDocumentComplianceScope({ guard_code: '7361', status: 'on_duty' })).toBe(true)
  })

  it('keeps temporarily-out staff — still on the payroll, still need documents', () => {
    for (const status of ['reserve', 'on_sick_leave', 'awol_unverified', 'suspended', 'for_interview']) {
      expect(inDocumentComplianceScope({ guard_code: '12345', status })).toBe(true)
    }
  })

  it('drops permanently-out staff', () => {
    for (const status of ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']) {
      expect(inDocumentComplianceScope({ guard_code: '12345', status })).toBe(false)
    }
  })

  it('drops office / training-only staff', () => {
    expect(inDocumentComplianceScope({ guard_code: null, status: 'office_staff' })).toBe(false)
  })

  it('drops seeded fixtures even though their status is on_duty', () => {
    expect(inDocumentComplianceScope({ guard_code: 'TESTPS-G001', status: 'on_duty' })).toBe(false)
  })
})

describe('partitionComplianceScope', () => {
  it('splits the real prod cohort shape and attributes each exclusion', () => {
    const rows = [
      { guard_code: '7361', status: 'on_duty' },
      { guard_code: '10238', status: 'reserve' },
      { guard_code: 'TEST-G001', status: 'on_duty' },
      { guard_code: 'TESTPS-G001', status: 'on_duty' },
      { guard_code: 'TESTF-G003', status: 'on_duty' },
      { guard_code: null, status: 'office_staff' },
      { guard_code: null, status: 'office_staff' },
    ]
    const { inScope, excluded } = partitionComplianceScope(rows)
    expect(inScope.map((r) => r.guard_code)).toEqual(['7361', '10238'])
    expect(excluded).toEqual({ fixtures: 3, officeStaff: 2 })
  })

  it('drops permanently-out staff without attributing them to a disclosed bucket', () => {
    const { inScope, excluded } = partitionComplianceScope([
      { guard_code: '111', status: 'on_duty' },
      { guard_code: '222', status: 'resigned' },
      { guard_code: '333', status: 'deceased' },
    ])
    expect(inScope).toHaveLength(1)
    expect(excluded).toEqual({ fixtures: 0, officeStaff: 0 })
  })

  it('does not let an already-terminated fixture inflate the fixture count', () => {
    // A fixture that was later marked resigned is silent, not a disclosed drop —
    // otherwise the footnote would claim exclusions the denominator never had.
    const { inScope, excluded } = partitionComplianceScope([
      { guard_code: 'TEST-G999', status: 'resigned' },
      { guard_code: 'TEST-G001', status: 'on_duty' },
    ])
    expect(inScope).toHaveLength(0)
    expect(excluded).toEqual({ fixtures: 1, officeStaff: 0 })
  })

  it('reports zero exclusions for an all-real roster', () => {
    const { inScope, excluded } = partitionComplianceScope([
      { guard_code: '1', status: 'on_duty' },
      { guard_code: '2', status: 'borrowed' },
    ])
    expect(inScope).toHaveLength(2)
    expect(excluded).toEqual({ fixtures: 0, officeStaff: 0 })
  })
})

describe('describeComplianceExclusions', () => {
  it('describes both cohorts at the real prod counts', () => {
    expect(describeComplianceExclusions({ fixtures: 19, officeStaff: 2 })).toBe(
      'Excludes 19 seeded test fixtures and 2 office staff — not subject to 201 document requirements.',
    )
  })

  it('singularises each cohort', () => {
    expect(describeComplianceExclusions({ fixtures: 1, officeStaff: 1 })).toBe(
      'Excludes 1 seeded test fixture and 1 office staff member — not subject to 201 document requirements.',
    )
  })

  it('omits a cohort with no exclusions (a detachment-scoped view often has one)', () => {
    expect(describeComplianceExclusions({ fixtures: 2, officeStaff: 0 })).toBe(
      'Excludes 2 seeded test fixtures — not subject to 201 document requirements.',
    )
    expect(describeComplianceExclusions({ fixtures: 0, officeStaff: 2 })).toBe(
      'Excludes 2 office staff — not subject to 201 document requirements.',
    )
  })

  it('returns null when nothing was excluded, so no footnote renders', () => {
    expect(describeComplianceExclusions({ fixtures: 0, officeStaff: 0 })).toBeNull()
  })
})
