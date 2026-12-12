import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'

// The Admin pill on the Out-Guards tracker follows the admin TIER
// (admin | super_admin | department_manager), not only the 'admin' role
// mergeAdminRoles injects.

vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: vi.fn(async () => new Map()) }))

import { loadOutGuards } from './tracker-data'

let db: ReturnType<typeof createFakeProfilesDb>

beforeEach(() => {
  db = createFakeProfilesDb(
    [
      { id: 'u-super', roles: ['super_admin'] },
      { id: 'u-dm', roles: ['department_manager'] },
      { id: 'u-sup', roles: ['supervisor'] },
    ],
    {
      employees: [{ id: 'g-1', full_name: 'Guard One', guard_code: 'G1', position: 'Guard', detachment_id: 'd-1', status: 'on_leave' }],
      guard_movement_reports: [{
        id: 'm-1', guard_id: 'g-1', detachment_id: 'd-1', movement_type: 'leave', review_status: 'acknowledged',
        submitted_by: 'u-super', reviewer_id: 'u-dm', edited_by: 'u-sup', effective_date: '2026-10-01',
        created_at: '2026-10-01T00:00:00Z',
      }],
    },
  )
})

describe('loadOutGuards admin pill', () => {
  it('looks profiles up by overlapping exactly the three tier roles, narrowed to the audit users', async () => {
    await loadOutGuards(db.client)
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('flags a super_admin submitter and a department_manager reviewer (no admin role) as admin, not a supervisor editor', async () => {
    const { rows } = await loadOutGuards(db.client)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ submitted_by_admin: true, reviewer_is_admin: true, edited_by_is_admin: false })
  })
})
