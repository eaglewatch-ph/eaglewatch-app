import { describe, it, expect } from 'vitest'
import { staticAudienceReach, type StaffingCensus } from '@/lib/notifications/audience-reach'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

// Mirrors the live org shape that produced the bug: deployment/discipline/hr
// staffed, every other department empty.
const CENSUS: StaffingCensus = {
  superAdmins: 1,
  departmentManagers: 3,
  admins: 10,
  adminClass: { deployment: 4, discipline: 4, hr: 1 },
  managerClass: { deployment: 2 },
}

const reach = (a: AudienceTarget[]) => staticAudienceReach(a, CENSUS)

describe('staticAudienceReach', () => {
  it('flags the real regression: an audience of departments nobody holds', () => {
    // admin:training.guard_stuck as it was live — 312 in-app rows in 30 days,
    // zero emails, because neither classification exists.
    //
    // Cast through `unknown`: AudienceTarget['c'] is already AdminClassification,
    // so TypeScript rejects these literals — which is the point. They reached
    // the table through SQL seed INSERTs, which never touch the TS validator.
    const v = reach([
      { t: 'class_admin', c: 'human-resources' },
      { t: 'class_admin', c: 'training' },
    ] as unknown as AudienceTarget[])
    expect(v.staticCount).toBe(0)
    expect(v.reachesNobody).toBe(true)
  })

  it('clears the same kind once repointed at the real department', () => {
    const v = reach([
      { t: 'class_admin', c: 'hr' },
      { t: 'class_manager', c: 'hr' },
    ] as AudienceTarget[])
    expect(v.staticCount).toBe(1)
    expect(v.reachesNobody).toBe(false)
  })

  it('does not flag a kind whose department is empty but has an owner leg', () => {
    const v = reach([
      { t: 'owner' },
      { t: 'class_admin', c: 'manhour' },   // valid vocabulary, 0 people
    ] as AudienceTarget[])
    expect(v.reachesNobody).toBe(false)
  })

  it('never flags a contextual audience — recipients resolve at event time', () => {
    const v = reach([{ t: 'detachment_supervisor' }] as AudienceTarget[])
    expect(v.staticCount).toBe(0)
    expect(v.hasContextual).toBe(true)
    expect(v.reachesNobody).toBe(false)
  })

  it('never flags a retain audience — routing is the caller’s, not the registry’s', () => {
    const v = reach([{ t: 'retain' }] as AudienceTarget[])
    expect(v.retain).toBe(true)
    expect(v.reachesNobody).toBe(false)
  })

  it('counts specific_users and external_emails as recipients by construction', () => {
    expect(reach([{ t: 'specific_users', ids: ['a', 'b'] }] as AudienceTarget[]).reachesNobody).toBe(false)
    expect(reach([{ t: 'external_emails', emails: ['ops@x.ph'] }] as AudienceTarget[]).reachesNobody).toBe(false)
  })

  it('treats an empty or missing audience as dead', () => {
    expect(reach([]).reachesNobody).toBe(true)
    expect(staticAudienceReach(null, CENSUS).reachesNobody).toBe(true)
    expect(staticAudienceReach(undefined, CENSUS).reachesNobody).toBe(true)
  })

  it('resolves role targets against the census', () => {
    expect(reach([{ t: 'owner' }] as AudienceTarget[]).staticCount).toBe(1)
    expect(reach([{ t: 'department_manager_global' }] as AudienceTarget[]).staticCount).toBe(3)
    expect(reach([{ t: 'all_admins' }] as AudienceTarget[]).staticCount).toBe(10)
  })
})
