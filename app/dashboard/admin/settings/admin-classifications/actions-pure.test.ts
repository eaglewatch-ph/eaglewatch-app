import { describe, it, expect } from 'vitest'
import { superAdminGrantBlocked } from './actions-pure'

describe('superAdminGrantBlocked', () => {
  it('allows a Super Admin to grant Super Admin', () => {
    expect(superAdminGrantBlocked({ callerIsSuperAdmin: true, wasSuperAdmin: false, nextSuperAdmin: true })).toBe(false)
  })
  it('allows a Super Admin to revoke Super Admin', () => {
    expect(superAdminGrantBlocked({ callerIsSuperAdmin: true, wasSuperAdmin: true, nextSuperAdmin: false })).toBe(false)
  })
  it('blocks a Department Manager granting Super Admin', () => {
    expect(superAdminGrantBlocked({ callerIsSuperAdmin: false, wasSuperAdmin: false, nextSuperAdmin: true })).toBe(true)
  })
  it('blocks a Department Manager revoking Super Admin', () => {
    expect(superAdminGrantBlocked({ callerIsSuperAdmin: false, wasSuperAdmin: true, nextSuperAdmin: false })).toBe(true)
  })
  it('allows a Department Manager when Super Admin is unchanged (e.g. editing other roles)', () => {
    expect(superAdminGrantBlocked({ callerIsSuperAdmin: false, wasSuperAdmin: false, nextSuperAdmin: false })).toBe(false)
    expect(superAdminGrantBlocked({ callerIsSuperAdmin: false, wasSuperAdmin: true, nextSuperAdmin: true })).toBe(false)
  })
})

import { isDepartmentlessAdmin } from './actions-pure'

// A plain Admin is scoped by departments: canViewSection / canEditSection loop
// over admin_classifications, so with none they return false for EVERY
// classified section — the account is silently view-only everywhere (3
// accounts on prod, 2026-09-24). Elevations bypass the classification check.
describe('isDepartmentlessAdmin', () => {
  it('flags a plain Admin with no department', () => {
    expect(isDepartmentlessAdmin(['admin'], [])).toBe(true)
    expect(isDepartmentlessAdmin(['sa', 'admin'], [])).toBe(true)
    expect(isDepartmentlessAdmin(['admin', 'guard'], null)).toBe(true)
  })
  it('passes a plain Admin with a department', () => {
    expect(isDepartmentlessAdmin(['admin'], ['operations'])).toBe(false)
  })
  it('passes the elevations, which see everything regardless', () => {
    expect(isDepartmentlessAdmin(['admin', 'department_manager'], [])).toBe(false)
    expect(isDepartmentlessAdmin(['admin', 'super_admin'], [])).toBe(false)
  })
  it('passes non-admins', () => {
    expect(isDepartmentlessAdmin(['sa'], [])).toBe(false)
    expect(isDepartmentlessAdmin([], [])).toBe(false)
  })
})

import { removesActiveSuperAdmin, wouldLockOutSuperAdmin, LAST_ACTIVE_SUPER_ADMIN_MESSAGE } from './actions-pure'

// The app-side twin of the database floor (trg_super_admin_floor, #2119): only an ACTIVE Super Admin counts, and it is "removed" by a
// role drop OR a status change, for any target (not only the caller).
describe('wouldLockOutSuperAdmin (active-only floor)', () => {
  const lastActive = { targetRoles: ['admin', 'super_admin'], targetStatus: 'active', nextSuperAdmin: true, nextStatus: 'active' }
  it('refuses demoting the last active Super Admin, even when an inactive Super Admin exists (the count is active-only: 1)', () => {
    expect(wouldLockOutSuperAdmin({ ...lastActive, nextSuperAdmin: false, activeSuperAdminCount: 1 })).toBe(true)
  })
  it.each(['pending', 'inactive'])('refuses setting the last active Super Admin to %s (roles unchanged)', (nextStatus) => {
    expect(wouldLockOutSuperAdmin({ ...lastActive, nextStatus, activeSuperAdminCount: 1 })).toBe(true)
  })
  it('refuses a role drop together with a status change', () => {
    expect(wouldLockOutSuperAdmin({ ...lastActive, nextSuperAdmin: false, nextStatus: 'pending', activeSuperAdminCount: 1 })).toBe(true)
  })
  it('allows each of those when a second ACTIVE Super Admin exists', () => {
    expect(wouldLockOutSuperAdmin({ ...lastActive, nextSuperAdmin: false, activeSuperAdminCount: 2 })).toBe(false)
    expect(wouldLockOutSuperAdmin({ ...lastActive, nextStatus: 'inactive', activeSuperAdminCount: 2 })).toBe(false)
  })
  it('allows a change that keeps the account an active Super Admin', () => {
    expect(wouldLockOutSuperAdmin({ ...lastActive, activeSuperAdminCount: 1 })).toBe(false)
  })
  it.each(['inactive', 'pending'])('never blocks removing or deactivating an already %s Super Admin', (status) => {
    const args = { targetRoles: ['admin', 'super_admin'], targetStatus: status, nextSuperAdmin: false, nextStatus: 'inactive', activeSuperAdminCount: 1 }
    expect(removesActiveSuperAdmin(args)).toBe(false)
    expect(wouldLockOutSuperAdmin(args)).toBe(false)
  })
  it('never blocks a non-Super-Admin', () => {
    expect(wouldLockOutSuperAdmin({ targetRoles: ['admin'], targetStatus: 'active', nextSuperAdmin: false, nextStatus: 'pending', activeSuperAdminCount: 1 })).toBe(false)
    expect(wouldLockOutSuperAdmin({ targetRoles: null, targetStatus: null, nextSuperAdmin: false, nextStatus: null, activeSuperAdminCount: 0 })).toBe(false)
  })
  it('the message is plain English', () => {
    expect(LAST_ACTIVE_SUPER_ADMIN_MESSAGE).toMatch(/last active Super Admin/)
  })
})
