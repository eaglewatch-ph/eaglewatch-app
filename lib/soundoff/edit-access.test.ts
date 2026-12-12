import { describe, it, expect } from 'vitest'
import { guardSoundoffEditAccess } from './edit-access'

describe('guardSoundoffEditAccess', () => {
  // Admin TIER, never the injected 'admin' bit: these profiles carry no 'admin' role.
  it.each([['department_manager'], ['super_admin'], ['admin']])(
    'a %s-only non-reporter can save (and so view)',
    (role) => {
      expect(guardSoundoffEditAccess([role], false)).toEqual({ canSave: true, canStaffEdit: false, canView: true })
    },
  )

  it('a supervisor with no right over the row can view but not save or staff-edit', () => {
    expect(guardSoundoffEditAccess(['supervisor'], false)).toEqual({ canSave: false, canStaffEdit: false, canView: true })
  })

  it('a guard whose own report it is can save', () => {
    expect(guardSoundoffEditAccess(['guard'], true)).toEqual({ canSave: true, canStaffEdit: false, canView: true })
  })

  it('a supervisor whose own report it is can save', () => {
    expect(guardSoundoffEditAccess(['supervisor'], true)).toEqual({ canSave: true, canStaffEdit: false, canView: true })
  })

  it.each([[['guard']], [['sa']], [[]]])(
    'a non-reporter with roles %j and no site right can neither view nor save',
    (roles) => {
      expect(guardSoundoffEditAccess(roles, false)).toEqual({ canSave: false, canStaffEdit: false, canView: false })
    },
  )

  it.each([['own-site'], ['cover']] as const)('a %s right opens the staff reason form, not the guard form', (right) => {
    expect(guardSoundoffEditAccess(['sa'], false, right)).toEqual({ canSave: false, canStaffEdit: true, canView: true })
  })

  it('a guard-form right wins over a staff right (no double form)', () => {
    expect(guardSoundoffEditAccess(['sa'], true, 'own-site')).toEqual({ canSave: true, canStaffEdit: false, canView: true })
    expect(guardSoundoffEditAccess(['admin'], false, 'own-site')).toEqual({ canSave: true, canStaffEdit: false, canView: true })
  })

  it('an admin / own-report right alone never opens the staff form', () => {
    expect(guardSoundoffEditAccess(['sa'], false, 'admin')).toMatchObject({ canStaffEdit: false })
    expect(guardSoundoffEditAccess(['sa'], false, 'own-report')).toMatchObject({ canStaffEdit: false })
  })
})
