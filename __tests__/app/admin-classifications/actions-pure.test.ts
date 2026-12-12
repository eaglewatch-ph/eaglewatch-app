import { describe, it, expect } from 'vitest'
import {
  ADMIN_FAMILY_ROLES,
  mergeAdminRoles,
  normalizeClassifications,
  wouldLockOutSuperAdmin,
  reconcileAccessStatus,
  diffCellChanges,
  type CellAction,
} from '@/app/dashboard/admin/settings/admin-classifications/actions-pure'

describe('ADMIN_FAMILY_ROLES', () => {
  it('contains exactly admin, super_admin, department_manager', () => {
    expect(ADMIN_FAMILY_ROLES.has('admin')).toBe(true)
    expect(ADMIN_FAMILY_ROLES.has('super_admin')).toBe(true)
    expect(ADMIN_FAMILY_ROLES.has('department_manager')).toBe(true)
    expect(ADMIN_FAMILY_ROLES.has('supervisor')).toBe(false)
    expect(ADMIN_FAMILY_ROLES.has('guard')).toBe(false)
    expect(ADMIN_FAMILY_ROLES.has('sa')).toBe(false)
  })
})

describe('mergeAdminRoles', () => {
  it('preserves non-admin-family roles in their original order', () => {
    const next = mergeAdminRoles(['guard', 'supervisor', 'sa'], {
      superAdmin: false, departmentManager: false,
    })
    expect(next).toEqual(['guard', 'supervisor', 'sa'])
  })

  it('strips all three admin-family roles when both toggles are false', () => {
    const next = mergeAdminRoles(['admin', 'super_admin', 'department_manager', 'guard'], {
      superAdmin: false, departmentManager: false,
    })
    expect(next).toEqual(['guard'])
  })

  it('adds super_admin + dept_manager and auto-injects admin when both are true', () => {
    const next = mergeAdminRoles(['guard'], {
      superAdmin: true, departmentManager: true,
    })
    expect(next).toEqual(['guard', 'super_admin', 'department_manager', 'admin'])
  })

  it('replaces existing admin-family roles and auto-injects admin for department_manager', () => {
    const next = mergeAdminRoles(['admin', 'super_admin', 'guard'], {
      superAdmin: false, departmentManager: true,
    })
    expect(next).toEqual(['guard', 'department_manager', 'admin'])
  })

  it('returns a new array (does not mutate input)', () => {
    const input = ['guard']
    const next = mergeAdminRoles(input, { superAdmin: true, departmentManager: false })
    expect(next).not.toBe(input)
    expect(input).toEqual(['guard'])
  })

  it('auto-injects admin when only super_admin is set', () => {
    const next = mergeAdminRoles(['guard'], { superAdmin: true, departmentManager: false })
    expect(next).toContain('admin')
    expect(next).toContain('super_admin')
  })

  it('auto-injects admin when only department_manager is set', () => {
    const next = mergeAdminRoles(['guard'], { superAdmin: false, departmentManager: true })
    expect(next).toContain('admin')
    expect(next).toContain('department_manager')
  })

  it('does NOT inject admin when neither RBAC role is set', () => {
    const next = mergeAdminRoles(['guard'], { superAdmin: false, departmentManager: false })
    expect(next).not.toContain('admin')
  })

  it('grants a standalone (scoped) admin when only admin is set', () => {
    const next = mergeAdminRoles(['guard'], { admin: true, superAdmin: false, departmentManager: false })
    expect(next).toEqual(['guard', 'admin'])
  })

  it('does not duplicate admin when admin + an elevation are both set', () => {
    const next = mergeAdminRoles(['guard'], { admin: true, superAdmin: false, departmentManager: true })
    expect(next).toEqual(['guard', 'department_manager', 'admin'])
    expect(next.filter((r) => r === 'admin')).toHaveLength(1)
  })

  it('removing admin (admin:false) strips the standalone admin role', () => {
    const next = mergeAdminRoles(['admin', 'guard'], { admin: false, superAdmin: false, departmentManager: false })
    expect(next).toEqual(['guard'])
  })
})

describe('normalizeClassifications', () => {
  it('accepts the empty list', () => {
    expect(normalizeClassifications([])).toEqual({ ok: true, value: [] })
  })

  it('accepts every canonical classification', () => {
    const all = ['deployment', 'discipline', 'manhour', 'accounting', 'materials', 'operations']
    const res = normalizeClassifications(all)
    expect(res).toMatchObject({ ok: true })
    if (res.ok) expect(new Set(res.value)).toEqual(new Set(all))
  })

  it('rejects an unknown classification and names the offending entry', () => {
    const res = normalizeClassifications(['deployment', 'payroll'])
    expect(res).toEqual({ ok: false, invalid: 'payroll' })
  })

  it('sorts the result alphabetically for stable audit-log diffs', () => {
    const res = normalizeClassifications(['operations', 'deployment', 'manhour'])
    expect(res).toEqual({ ok: true, value: ['deployment', 'manhour', 'operations'] })
  })
})

// The floor counts only ACTIVE super_admins and covers a status change as well as a role drop, for ANY target (issue #2119; more cases in
// app/dashboard/admin/settings/admin-classifications/actions-pure.test.ts).
describe('wouldLockOutSuperAdmin', () => {
  const base = {
    targetRoles: ['admin', 'super_admin'],
    targetStatus: 'active',
    nextSuperAdmin: false,
    nextStatus: 'active',
    activeSuperAdminCount: 1,
  }

  it('blocks: the last active super_admin is demoted', () => {
    expect(wouldLockOutSuperAdmin(base)).toBe(true)
  })

  it('does NOT block when there are other ACTIVE super_admins', () => {
    expect(wouldLockOutSuperAdmin({ ...base, activeSuperAdminCount: 2 })).toBe(false)
  })

  it('blocks when someone else demotes the last active super_admin (was caller-only before the active-only floor)', () => {
    expect(wouldLockOutSuperAdmin(base)).toBe(true)
  })

  it('does NOT block when the target is keeping super_admin and staying active', () => {
    expect(wouldLockOutSuperAdmin({ ...base, nextSuperAdmin: true })).toBe(false)
  })

  it('blocks when the active count is zero (inconsistent state) rather than waving the change through', () => {
    expect(wouldLockOutSuperAdmin({ ...base, activeSuperAdminCount: 0 })).toBe(true)
  })

  it('blocks a status change of the last active super_admin that keeps the role', () => {
    expect(wouldLockOutSuperAdmin({ ...base, nextSuperAdmin: true, nextStatus: 'pending' })).toBe(true)
  })
})

describe('reconcileAccessStatus', () => {
  it('activates a pending office-staff account that just got an admin role', () => {
    expect(reconcileAccessStatus(['department_manager', 'admin'], 'pending')).toBe('active')
  })

  it('activates when granting super_admin even to an inactive (offboarded) account', () => {
    expect(reconcileAccessStatus(['super_admin', 'admin'], 'inactive')).toBe('active')
  })

  it('no change when an admin account is already active', () => {
    expect(reconcileAccessStatus(['department_manager', 'admin'], 'active')).toBe(null)
  })

  it('keeps a linked guard active when admin roles are removed (still operational)', () => {
    expect(reconcileAccessStatus(['guard'], 'active')).toBe(null)
  })

  it('sends a pure-admin account back to pending when all admin roles are removed', () => {
    expect(reconcileAccessStatus([], 'active')).toBe('pending')
  })

  it('does not disturb an already-pending account with no roles', () => {
    expect(reconcileAccessStatus([], 'pending')).toBe(null)
  })

  it('does not reactivate/flip an inactive account that has no roles', () => {
    expect(reconcileAccessStatus([], 'inactive')).toBe(null)
  })

  it('admin-family presence wins even alongside operational roles', () => {
    expect(reconcileAccessStatus(['guard', 'super_admin', 'admin'], 'pending')).toBe('active')
  })
})

describe('diffCellChanges', () => {
  function set(...xs: CellAction[]) { return new Set<CellAction>(xs) }

  it('empty → both allowed (R=T, W=T): no changes', () => {
    expect(diffCellChanges(set(), { read: true, write: true })).toEqual([])
  })

  it('empty → both denied: inserts read + write', () => {
    const r = diffCellChanges(set(), { read: false, write: false })
    expect(r).toContainEqual({ action: 'read',  restricted: true })
    expect(r).toContainEqual({ action: 'write', restricted: true })
    expect(r).toHaveLength(2)
  })

  it('empty → only write denied: inserts write', () => {
    expect(diffCellChanges(set(), { read: true, write: false })).toEqual([
      { action: 'write', restricted: true },
    ])
  })

  it('empty → only read denied: inserts read', () => {
    expect(diffCellChanges(set(), { read: false, write: true })).toEqual([
      { action: 'read', restricted: true },
    ])
  })

  it('has read+write → both allowed: deletes both', () => {
    const r = diffCellChanges(set('read', 'write'), { read: true, write: true })
    expect(r).toContainEqual({ action: 'read',  restricted: false })
    expect(r).toContainEqual({ action: 'write', restricted: false })
    expect(r).toHaveLength(2)
  })

  it('has write → read allowed, write allowed (accounting unlocks edits): deletes write only', () => {
    expect(diffCellChanges(set('write'), { read: true, write: true })).toEqual([
      { action: 'write', restricted: false },
    ])
  })

  it('legacy "all" row, both allowed: deletes the all row', () => {
    expect(diffCellChanges(set('all'), { read: true, write: true })).toEqual([
      { action: 'all', restricted: false },
    ])
  })

  it('legacy "all" row, read allowed only: deletes all + inserts write', () => {
    const r = diffCellChanges(set('all'), { read: true, write: false })
    expect(r).toContainEqual({ action: 'write', restricted: true })
    expect(r).toContainEqual({ action: 'all',   restricted: false })
    expect(r).toHaveLength(2)
  })

  it('legacy "all" row, both denied: normalizes to read + write, drops all', () => {
    const r = diffCellChanges(set('all'), { read: false, write: false })
    expect(r).toContainEqual({ action: 'read',  restricted: true })
    expect(r).toContainEqual({ action: 'write', restricted: true })
    expect(r).toContainEqual({ action: 'all',   restricted: false })
    expect(r).toHaveLength(3)
  })

  it('idempotent — no change when already at target', () => {
    expect(diffCellChanges(set('write'), { read: true, write: false })).toEqual([])
    expect(diffCellChanges(set('read'),  { read: false, write: true })).toEqual([])
    expect(diffCellChanges(set('read', 'write'), { read: false, write: false })).toEqual([])
  })
})
