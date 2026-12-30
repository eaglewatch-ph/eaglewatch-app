import { describe, it, expect } from 'vitest'
import {
  isInquiryConverted, markInquiryConverted,
  isApplicationHired, markApplicationHired,
  buildImportedWorkExperienceRow,
} from '@/lib/website-leads/conversion'

describe('inquiry converted breadcrumb', () => {
  const conv = { client_id: 'c1', detachment_id: 'd1', at: '2026-06-17T00:00:00.000Z', by: 'u1' }
  it('detects and stamps, preserving existing meta keys', () => {
    expect(isInquiryConverted({})).toBe(false)
    const next = markInquiryConverted({ status_history: [1] }, conv)
    expect(isInquiryConverted(next)).toBe(true)
    expect((next as any).converted).toEqual(conv)
    expect((next as any).status_history).toEqual([1]) // untouched
  })
  it('is idempotent — a second stamp is a no-op', () => {
    const once = markInquiryConverted({}, conv)
    const twice = markInquiryConverted(once, { ...conv, detachment_id: 'OTHER' })
    expect((twice as any).converted.detachment_id).toBe('d1') // unchanged
  })
})

describe('application hired breadcrumb', () => {
  it('detects, stamps, and is idempotent', () => {
    expect(isApplicationHired({})).toBe(false)
    const next = markApplicationHired({ x: 1 }, { employeeId: 'e1', at: 'T', by: 'u1' })
    expect(isApplicationHired(next)).toBe(true)
    expect((next as any).hired_employee_id).toBe('e1')
    expect((next as any).x).toBe(1)
    const again = markApplicationHired(next, { employeeId: 'e2', at: 'T2', by: 'u2' })
    expect((again as any).hired_employee_id).toBe('e1')
  })
})

describe('buildImportedWorkExperienceRow', () => {
  it('builds a flagged free-text row when experience is present', () => {
    const r = buildImportedWorkExperienceRow({ employeeId: 'e1', experience: '5 yrs mall guard', createdBy: 'u1', applicationId: 'a1' })
    expect(r).not.toBeNull()
    expect(r!.employee_id).toBe('e1')
    expect(r!.employer_name).toBe('Imported from website application')
    expect(r!.responsibilities).toBe('5 yrs mall guard')
    expect(r!.is_security_related).toBe(false)
    expect(r!.created_by).toBe('u1')
    expect(r!.imported_from_application).toBe('a1')
  })
  it('returns null for empty/blank experience (nothing to import)', () => {
    expect(buildImportedWorkExperienceRow({ employeeId: 'e1', experience: '   ', createdBy: null, applicationId: 'a1' })).toBeNull()
    expect(buildImportedWorkExperienceRow({ employeeId: 'e1', experience: null, createdBy: null, applicationId: 'a1' })).toBeNull()
  })
})

import { readClientScaffold, isClientScaffolded, markClientScaffolded } from '../conversion'

describe('client scaffold breadcrumb', () => {
  const s = { client_id: 'c1', client_name: 'Acme', matched: false, at: '2026-06-21T00:00:00Z', by: 'u1' }

  it('reads a valid scaffold and returns null for missing/malformed', () => {
    expect(readClientScaffold({ client_scaffold: s })).toEqual(s)
    expect(readClientScaffold({})).toBeNull()
    expect(readClientScaffold(null)).toBeNull()
    expect(readClientScaffold({ client_scaffold: { client_name: 'x' } })).toBeNull() // no client_id
  })

  it('stamps, preserves other keys, and is idempotent', () => {
    const out = markClientScaffolded({ status_history: [] }, s)
    expect(out.client_scaffold).toEqual(s)
    expect(out.status_history).toEqual([])
    expect(isClientScaffolded(out)).toBe(true)
    // second stamp is a no-op (keeps the first)
    const again = markClientScaffolded(out, { ...s, client_id: 'c2' })
    expect((again.client_scaffold as any).client_id).toBe('c1')
  })

  it('never scaffolds an already-converted inquiry', () => {
    const converted = { converted: { client_id: 'cc', detachment_id: 'd', at: 'x', by: null } }
    const out = markClientScaffolded(converted, s)
    expect(out.client_scaffold).toBeUndefined()
  })
})
