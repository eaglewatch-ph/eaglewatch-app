import { describe, expect, it } from 'vitest'
import { displayRoles } from '../account-roles'

describe('displayRoles', () => {
  it('drops the auto-injected admin under super_admin', () => {
    expect(displayRoles(['admin', 'super_admin'])).toEqual(['super_admin'])
  })
  it('drops admin under department_manager and keeps other roles after it', () => {
    expect(displayRoles(['supervisor', 'admin', 'department_manager'])).toEqual(['department_manager', 'supervisor'])
  })
  it('keeps admin when it is the only admin-family role', () => {
    expect(displayRoles(['admin'])).toEqual(['admin'])
    expect(displayRoles(['guard', 'admin'])).toEqual(['admin', 'guard'])
  })
  it('leaves field roles in stored order', () => {
    expect(displayRoles(['guard'])).toEqual(['guard'])
    expect(displayRoles(['sa', 'guard'])).toEqual(['sa', 'guard'])
  })
  it('puts the highest operational role first: sa, then supervisor, then guard', () => {
    expect(displayRoles(['guard', 'supervisor', 'sa'])).toEqual(['sa', 'supervisor', 'guard'])
    expect(displayRoles(['guard', 'supervisor'])).toEqual(['supervisor', 'guard'])
    expect(displayRoles(['guard', 'admin', 'super_admin'])).toEqual(['super_admin', 'guard'])
  })
  it('keeps the admin family ahead of operational roles, and other roles last in stored order', () => {
    expect(displayRoles(['guard', 'supervisor', 'sa', 'admin'])).toEqual(['admin', 'sa', 'supervisor', 'guard'])
    expect(displayRoles(['discipline_officer', 'guard'])).toEqual(['guard', 'discipline_officer'])
  })
  it('removes duplicates and handles no roles', () => {
    expect(displayRoles(['guard', 'guard'])).toEqual(['guard'])
    expect(displayRoles([])).toEqual([])
  })
  it('does not mutate its input', () => {
    const roles = ['admin', 'super_admin'] as const
    displayRoles(roles)
    expect(roles).toEqual(['admin', 'super_admin'])
  })
})
