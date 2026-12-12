import { describe, it, expect } from 'vitest'
import { planAudience } from '@/lib/notifications/audience'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

describe('planAudience', () => {
  it('maps department admin + manager targets to predicates', () => {
    const p = planAudience([
      { t: 'class_admin', c: 'deployment' },
      { t: 'class_admin', c: 'manhour' },
      { t: 'class_manager', c: 'deployment' },
    ])
    expect(p.adminClassifications.sort()).toEqual(['deployment', 'manhour'])
    expect(p.managerClassifications).toEqual(['deployment'])
    expect(p.roles).toEqual([])
    expect(p.contextual).toEqual([])
    expect(p.retain).toBe(false)
  })

  it('maps owner + global manager to roles', () => {
    const p = planAudience([
      { t: 'owner' }, { t: 'department_manager_global' },
    ])
    expect(p.roles.sort()).toEqual(['department_manager', 'super_admin'])
  })

  it('collects contextual targets and specific users', () => {
    const p = planAudience([
      { t: 'detachment_supervisor' }, { t: 'subject_guard' },
      { t: 'specific_users', ids: ['a', 'b'] },
    ])
    expect(p.contextual.sort()).toEqual(['detachment_supervisor', 'subject_guard'])
    expect(p.specificUserIds.sort()).toEqual(['a', 'b'])
  })

  it('flags retain and ignores other targets when present', () => {
    const p = planAudience([{ t: 'retain' }])
    expect(p.retain).toBe(true)
  })

  it('survives a malformed specific_users target with no ids[]', () => {
    // Matches the bad seed row (personal, website.lead_assigned); the fan-out
    // resolver must not throw on `for (const id of t.ids)` when ids is missing.
    const p = planAudience([{ t: 'specific_users' } as AudienceTarget])
    expect(p.specificUserIds).toEqual([])
  })

  it('dedups repeated classifications', () => {
    const p = planAudience([
      { t: 'class_admin', c: 'deployment' }, { t: 'class_admin', c: 'deployment' },
    ])
    expect(p.adminClassifications).toEqual(['deployment'])
  })

  it('maps all_admins to the admin role (legacy admin-pool parity)', () => {
    const p = planAudience([{ t: 'all_admins' }])
    expect(p.roles).toEqual(['admin'])
    expect(p.retain).toBe(false)
  })
})
