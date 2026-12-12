// __tests__/lib/employees/link-defaults.test.ts
import { describe, it, expect } from 'vitest'
import { resolveLinkDefaults, DEFAULT_LINK_POSITION } from '@/lib/employees/link-defaults'

const blank = { position: null, employmentType: null }

describe('resolveLinkDefaults', () => {
  it('defaults a plain guard to Security Guard + field employee', () => {
    expect(resolveLinkDefaults(blank)).toEqual({
      position: DEFAULT_LINK_POSITION,
      employment_type: 'field_employee',
    })
  })

  it('uses the detachment-roster title when the person holds one', () => {
    expect(resolveLinkDefaults({ ...blank, supervisorTitles: ['Supervisor Reliever'] }))
      .toEqual({ position: 'Supervisor Reliever', employment_type: 'field_employee' })
  })

  it('picks the highest-ranking title when the person covers several sites', () => {
    expect(resolveLinkDefaults({
      ...blank,
      supervisorTitles: ['Security Assistant', 'Detachment Commander'],
    })).toEqual({ position: 'Detachment Commander', employment_type: 'field_employee' })
  })

  it('never overwrites a position an admin already chose', () => {
    // Even against a roster title — the stored value wins, and employment_type
    // is then derived from the STORED position, not from the roster.
    expect(resolveLinkDefaults({
      position: 'Security Assistant',
      employmentType: null,
      supervisorTitles: ['Detachment Commander'],
    })).toEqual({ employment_type: 'field_employee' })
  })

  it('never overwrites a stored employment type', () => {
    expect(resolveLinkDefaults({ position: null, employmentType: 'office_employee' }))
      .toEqual({ position: DEFAULT_LINK_POSITION })
  })

  it('returns an empty patch when both fields are already set', () => {
    expect(resolveLinkDefaults({ position: 'Supervisor', employmentType: 'field_employee' }))
      .toEqual({})
  })

  it('treats whitespace as blank', () => {
    expect(resolveLinkDefaults({ position: '   ', employmentType: '  ' })).toEqual({
      position: DEFAULT_LINK_POSITION,
      employment_type: 'field_employee',
    })
  })

  it('files an office title as an office employee, not a field employee', () => {
    // The rule that stops rule #1 being undone at link time: employment_type is
    // derived from the resolved position rather than hardcoded.
    expect(resolveLinkDefaults({ position: 'Super Admin', employmentType: null }))
      .toEqual({ employment_type: 'office_employee' })
  })

  it('ignores blank roster titles rather than storing one', () => {
    expect(resolveLinkDefaults({ ...blank, supervisorTitles: [null, '', undefined] }))
      .toEqual({ position: DEFAULT_LINK_POSITION, employment_type: 'field_employee' })
  })
})
