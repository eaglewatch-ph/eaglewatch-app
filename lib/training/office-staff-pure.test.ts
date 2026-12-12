import { describe, it, expect } from 'vitest'
import { buildOfficeStaffInsert, isBenignDuplicateInsertError, positionForRoles, nextOfficePosition } from './office-staff-pure'

describe('buildOfficeStaffInsert', () => {
  it('builds a contained training-only row', () => {
    const row = buildOfficeStaffInsert('user-123', { full_name: 'Dana Reyes', email: 'w@x.com', roles: ['department_manager','admin'] })
    expect(row).toEqual({
      user_id: 'user-123', full_name: 'Dana Reyes',
      employee_type: 'office', status: 'office_staff',
      position: 'Department Manager', employment_type: 'office_employee',
      guard_code: null, detachment_id: null,
    })
  })
  it('falls back to email when name is missing', () => {
    const row = buildOfficeStaffInsert('u2', { full_name: null, email: 'a@b.com', roles: ['admin'] })
    expect(row.full_name).toBe('a@b.com')
    expect(row.position).toBe('Administrator')
  })
  it('files office staff as office employees, never field employees', () => {
    // employment_type is `required` on the employee form; leaving it null is
    // what put every admin record one save away from a validation failure.
    for (const roles of [['admin'], ['department_manager'], ['super_admin']]) {
      expect(buildOfficeStaffInsert('u', { full_name: 'X', email: 'x@y.com', roles }).employment_type)
        .toBe('office_employee')
    }
  })
})

describe('positionForRoles', () => {
  it('ranks super_admin > department_manager > admin', () => {
    expect(positionForRoles(['admin','super_admin'])).toBe('Super Admin')
    expect(positionForRoles(['admin','department_manager'])).toBe('Department Manager')
    expect(positionForRoles(['admin'])).toBe('Administrator')
  })
})

// buildOfficeStaffInsert mints `position` from the roles at INSERT time only,
// so a promoted admin used to keep their old title forever. setUserAdminRoles
// calls nextOfficePosition on every tier change to close that gap — and the
// helper has to be conservative about which rows it is allowed to rename.
describe('nextOfficePosition', () => {
  it('re-titles a promoted admin', () => {
    expect(nextOfficePosition('Department Manager', ['admin', 'super_admin'])).toBe('Super Admin')
    expect(nextOfficePosition('Administrator', ['admin', 'department_manager'])).toBe('Department Manager')
  })

  it('re-titles a demoted admin who still holds a tier', () => {
    expect(nextOfficePosition('Super Admin', ['admin', 'department_manager'])).toBe('Department Manager')
    expect(nextOfficePosition('Super Admin', ['admin'])).toBe('Administrator')
  })

  it('returns null when the title already matches (no needless write)', () => {
    expect(nextOfficePosition('Super Admin', ['admin', 'super_admin'])).toBeNull()
    expect(nextOfficePosition('Administrator', ['admin'])).toBeNull()
    expect(nextOfficePosition('Department Manager', ['admin', 'department_manager'])).toBeNull()
  })

  it('tolerates surrounding whitespace on the stored title', () => {
    expect(nextOfficePosition('  Department Manager  ', ['admin', 'super_admin'])).toBe('Super Admin')
  })

  it('never touches a title this module does not mint', () => {
    // A roster-derived or hand-set title is the admin's deliberate choice.
    for (const p of ['Security Guard', 'Supervisor', 'Security Assistant', 'Safety Marshal', '', null, undefined]) {
      expect(nextOfficePosition(p, ['admin', 'super_admin'])).toBeNull()
    }
  })

  it('never touches the perf fixture row', () => {
    // Office-typed but not a person; renaming it would drag it into the office
    // cohort that isFixturePosition exists to keep it out of.
    expect(nextOfficePosition('Perf Test Fixture', ['admin', 'super_admin'])).toBeNull()
  })

  it('does not re-title an account that lost its last admin role', () => {
    // positionForRoles bottoms out at 'Administrator', so a bare call would
    // relabel a de-provisioned account as one. Status handling is
    // reconcileAccessStatus's job, not this helper's.
    expect(nextOfficePosition('Super Admin', [])).toBeNull()
    expect(nextOfficePosition('Super Admin', ['guard'])).toBeNull()
    expect(nextOfficePosition('Department Manager', null)).toBeNull()
    expect(nextOfficePosition('Administrator', undefined)).toBeNull()
  })
})

// The "still holds an admin-tier role" guard is isAdminRole: a profile whose roles
// carry ONLY department_manager / super_admin (no injected legacy 'admin') is still
// in the tier and must be re-titled; a non-tier role must not be.
describe('nextOfficePosition (admin tier without the legacy admin role)', () => {
  it('re-titles a department_manager-only account', () => {
    expect(nextOfficePosition('Administrator', ['department_manager'])).toBe('Department Manager')
  })

  it('re-titles a super_admin-only account', () => {
    expect(nextOfficePosition('Department Manager', ['super_admin'])).toBe('Super Admin')
  })

  it('leaves an account with only a non-tier office role alone', () => {
    expect(nextOfficePosition('Super Admin', ['supervisor'])).toBeNull()
    expect(nextOfficePosition('Department Manager', ['office_staff'])).toBeNull()
  })
})

describe('isBenignDuplicateInsertError', () => {
  it('treats the one-holder trigger refusal like the unique-index duplicate, so a racing load is not logged as a failed insert', () => {
    expect(isBenignDuplicateInsertError('duplicate key value violates unique constraint "employees_office_user_id_uniq"')).toBe(true)
    expect(isBenignDuplicateInsertError('account_already_linked: This login is already linked to another employee. Unlink it there first.')).toBe(true)
    expect(isBenignDuplicateInsertError('permission denied for table employees')).toBe(false)
  })
})
