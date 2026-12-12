import { describe, it, expect } from 'vitest'
import { resolveRoleAndMethod } from '@/lib/deployment-soundoff/record-auth'

const GUARD = 'emp-guard-1'

describe('resolveRoleAndMethod (arrival sound-off capture authorization)', () => {
  it('caller is the AO guard → guard / verified (wins even with admin role)', () => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: GUARD, guardId: GUARD, roles: ['admin'], supervisesDetachment: true }),
    ).toEqual({ role: 'guard', method: 'verified' })
  })

  it('admin (not the guard) → admin / relayed', () => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: 'emp-admin', guardId: GUARD, roles: ['admin'], supervisesDetachment: false }),
    ).toEqual({ role: 'admin', method: 'relayed' })
  })

  // Admin TIER, not the injected 'admin' bit; still recorded under 'admin' (the DB CHECK allows only guard/supervisor/admin).
  it.each([[['department_manager']], [['super_admin']]])('%j-only (not the guard) → admin / relayed', (roles) => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: 'emp-admin', guardId: GUARD, roles, supervisesDetachment: false }),
    ).toEqual({ role: 'admin', method: 'relayed' })
  })

  it('supervisor who supervises the detachment → supervisor / relayed', () => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: 'emp-sup', guardId: GUARD, roles: ['supervisor'], supervisesDetachment: true }),
    ).toEqual({ role: 'supervisor', method: 'relayed' })
  })

  it('supervisor who does NOT supervise the detachment → null', () => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: 'emp-sup', guardId: GUARD, roles: ['supervisor'], supervisesDetachment: false }),
    ).toBeNull()
  })

  it('unrelated caller (no admin/supervisor, not the guard) → null', () => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: 'emp-other', guardId: GUARD, roles: ['sa', 'guard'], supervisesDetachment: false }),
    ).toBeNull()
  })

  it('caller with no employee id and no privileged role → null', () => {
    expect(
      resolveRoleAndMethod({ callerEmployeeId: null, guardId: GUARD, roles: [], supervisesDetachment: false }),
    ).toBeNull()
  })
})
