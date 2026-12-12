import { describe, it, expect } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { canFileRosterMovements } from '../can-file-roster-movements'

const access = (over: Partial<AdminAccess>): AdminAccess => ({
  userId: 'u1', roles: ['admin'], isAdmin: true, isSuperAdmin: false, isDepartmentManager: false,
  classifications: ['operations'], managerClassifications: [], restrictions: new Set<string>(), ...over,
} as AdminAccess)

describe('canFileRosterMovements', () => {
  it('an admin who may edit both Deployment and reports-supervisor can', () => {
    expect(canFileRosterMovements(true, access({}))).toBe(true)
  })

  it('an admin read-only on Deployment cannot, even with reports-supervisor edit', () => {
    expect(canFileRosterMovements(true, access({ restrictions: new Set(['operations:deployment:write']) }))).toBe(false)
  })

  it('an admin read-only on reports-supervisor cannot (the action refuses them first)', () => {
    expect(canFileRosterMovements(true, access({ restrictions: new Set(['operations:reports-supervisor:write']) }))).toBe(false)
  })

  it('an admin with no access snapshot cannot', () => {
    expect(canFileRosterMovements(true, null)).toBe(false)
  })

  it('a supervisor is never narrowed', () => {
    expect(canFileRosterMovements(false, null)).toBe(true)
  })
})
