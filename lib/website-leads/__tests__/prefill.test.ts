import { describe, it, expect } from 'vitest'
import {
  mapApplicantPosition,
  inquiryToDetachmentDefaults,
  applicationToEmployeeDefaults,
} from '@/lib/website-leads/prefill'

describe('mapApplicantPosition', () => {
  it('maps guard-ish and unknown values to Security Guard (default)', () => {
    expect(mapApplicantPosition('Security Guard')).toBe('Security Guard')
    expect(mapApplicantPosition('Lady Guard')).toBe('Security Guard')
    expect(mapApplicantPosition('Roving guard')).toBe('Security Guard')
    expect(mapApplicantPosition('Security Officer')).toBe('Security Guard')
    expect(mapApplicantPosition('')).toBe('Security Guard')
    expect(mapApplicantPosition(null)).toBe('Security Guard')
  })
  it('maps supervisor- and SA-ish values to their canonical positions', () => {
    expect(mapApplicantPosition('Shift Supervisor')).toBe('Supervisor')
    expect(mapApplicantPosition('Detachment Commander')).toBe('Supervisor')
    expect(mapApplicantPosition('Team Lead')).toBe('Supervisor')
    expect(mapApplicantPosition('Security Assistant')).toBe('Security Assistant')
  })
})

describe('inquiryToDetachmentDefaults', () => {
  it('maps inquiry fields and composes the remarks line with guard count', () => {
    const dv = inquiryToDetachmentDefaults(
      { company: 'Acme', contact_person: 'Jane', phone: '0917', email: 'a@b.c', site_details: 'Lobby + 2 gates', num_guards: 6 },
      'client-1',
    )
    expect(dv.name).toBe('Acme')
    expect(dv.client_id).toBe('client-1')
    expect(dv.primary_contact).toBe('Jane')
    expect(dv.contact_number).toBe('0917')
    expect(dv.email).toBe('a@b.c')
    expect(dv.remarks).toContain('Lobby + 2 gates')
    expect(dv.remarks).toContain('requested ~6 guards')
  })
  it('tolerates nulls and omits the guard count when absent', () => {
    const dv = inquiryToDetachmentDefaults(
      { company: null, contact_person: null, phone: null, email: null, site_details: null, num_guards: null },
      null,
    )
    expect(dv.name).toBe('')
    expect(dv.client_id).toBe('')
    expect(dv.remarks).toContain('Website inquiry')
    expect(dv.remarks).not.toContain('requested')
  })
})

describe('applicationToEmployeeDefaults', () => {
  it('splits the full name and maps mobile + position', () => {
    const dv = applicationToEmployeeDefaults({ full_name: 'Juan Cruz', mobile: '09171234567', position: 'Lady Guard' })
    expect(dv.last_name).toBe('Cruz')
    expect(dv.first_name).toBe('Juan')
    expect(dv.contact_number).toBe('09171234567')
    expect(dv.position).toBe('Security Guard')
  })
  it('never sets id (must stay create-mode) and tolerates nulls', () => {
    const dv = applicationToEmployeeDefaults({ full_name: null, mobile: null, position: null })
    expect('id' in dv).toBe(false)
    expect(dv.first_name).toBe('')
    expect(dv.position).toBe('Security Guard')
  })
})
