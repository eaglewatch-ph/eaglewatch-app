import { describe, it, expect } from 'vitest'
import { collectSupervisorUserIds } from '@/lib/notifications/collect-supervisor-ids'

const row = (user_id: string | null, status: string | null, linked: string[] = []) =>
  ({ employees: { user_id, linked_user_ids: linked, status } })

describe('collectSupervisorUserIds', () => {
  it('collects primary + coverage user ids, deduped, including linked accounts', () => {
    const sups = [row('u1', 'on_duty', ['u1b']), row('u1', 'on_duty')]
    const covs = [row('u2', 'reserve')]
    expect(collectSupervisorUserIds(sups, covs).sort()).toEqual(['u1', 'u1b', 'u2'])
  })
  it('collects linked accounts even when the employee has no primary user_id', () => {
    const sups = [row(null, 'on_duty', ['u3'])]
    expect(collectSupervisorUserIds(sups, null)).toEqual(['u3'])
  })
  it('drops permanent-out supervisors — all 5 terminal statuses, linked ids included', () => {
    const sups = ['dismissed', 'backout', 'resigned', 'awol_permanent', 'deceased']
      .map((s, i) => row(`u${i}`, s, [`u${i}x`]))
    expect(collectSupervisorUserIds(sups, null)).toEqual([])
  })
  it('keeps out-but-not-terminal and null statuses (suspended, awol_confirmed, null)', () => {
    const sups = [row('a', 'suspended'), row('b', 'awol_confirmed'), row('c', null)]
    expect(collectSupervisorUserIds(sups, undefined).sort()).toEqual(['a', 'b', 'c'])
  })
  it('tolerates null/undefined inputs and rows without an employee embed', () => {
    expect(collectSupervisorUserIds(null, undefined)).toEqual([])
    expect(collectSupervisorUserIds([{ employees: null }], null)).toEqual([])
  })
})
