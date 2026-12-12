import { describe, expect, it } from 'vitest'
import { resolveLinkDefaults } from './link-defaults'

describe('resolveLinkDefaults — storedType', () => {
  it('without a stored type a blank position still defaults to Security Guard (linkEmployeeByGuardCode path)', () => {
    expect(resolveLinkDefaults({ position: null, employmentType: null })).toEqual({
      position: 'Security Guard', employment_type: 'field_employee',
    })
  })

  it('a blank position follows the STORED type', () => {
    expect(resolveLinkDefaults({ position: null, employmentType: 'field_employee', storedType: 'sa' }))
      .toEqual({ position: 'Security Assistant' })
    expect(resolveLinkDefaults({ position: '', employmentType: 'field_employee', storedType: 'guard' }))
      .toEqual({ position: 'Security Guard' })
    expect(resolveLinkDefaults({ position: null, employmentType: 'field_employee', storedType: 'supervisor' }))
      .toEqual({ position: 'Supervisor' })
  })

  it('uses a roster title only when it agrees with the stored type', () => {
    expect(resolveLinkDefaults({
      position: null, employmentType: 'field_employee', storedType: 'supervisor',
      supervisorTitles: ['Detachment Commander'],
    })).toEqual({ position: 'Detachment Commander' })
    expect(resolveLinkDefaults({
      position: null, employmentType: 'field_employee', storedType: 'guard',
      supervisorTitles: ['Detachment Commander'],
    })).toEqual({ position: 'Security Guard' })
  })

  it('leaves an office record\'s blank position blank and files it as office staff', () => {
    expect(resolveLinkDefaults({ position: null, employmentType: null, storedType: 'office' }))
      .toEqual({ employment_type: 'office_employee' })
  })

  it('never overwrites a stored position', () => {
    expect(resolveLinkDefaults({ position: 'Security Guard', employmentType: 'field_employee', storedType: 'sa' }))
      .toEqual({})
  })
})
