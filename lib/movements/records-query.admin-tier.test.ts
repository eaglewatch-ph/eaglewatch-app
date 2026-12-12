import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'
import type { MovementRecordsParams } from './records-params'

// The Admin pill beside a submitter / reviewer / editor follows the admin TIER
// (admin | super_admin | department_manager), not only the 'admin' role
// mergeAdminRoles injects.

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db.client) }))
vi.mock('./guard-search', () => ({ resolveGuardSearch: vi.fn(async () => null), applyGuardSearch: (q: unknown) => q }))
vi.mock('./resolve-user-names', () => ({ resolveUserNames: vi.fn(async () => new Map()) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: vi.fn(async () => new Map()) }))

import { loadMovementRecords } from './records-query'

const params: MovementRecordsParams = {
  q: '', det: '', type: '', status: '', startDate: '', endDate: '',
  trainingGap: false, page: 1, pageSize: 50, sort: null,
} as never

beforeEach(() => {
  db = createFakeProfilesDb(
    [
      { id: 'u-super', roles: ['super_admin'] },
      { id: 'u-dm', roles: ['department_manager'] },
      { id: 'u-sup', roles: ['supervisor'] },
    ],
    {
      v_guard_movement_queue: [
        { id: 'm-1', guard_id: 'g-1', submitted_by: 'u-super', reviewer_id: 'u-dm', edited_by: 'u-sup', movement_type: 'leave', review_status: 'pending', created_at: '2026-10-08T00:00:00Z' },
      ],
    },
  )
})

describe('loadMovementRecords admin pill', () => {
  it('looks profiles up by overlapping exactly the three tier roles', async () => {
    await loadMovementRecords({ params })
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('flags a super_admin submitter and a department_manager reviewer (no admin role) as admin, not a supervisor editor', async () => {
    const { rows } = await loadMovementRecords({ params })
    expect(rows[0]).toMatchObject({ submitted_by_admin: true, reviewer_is_admin: true, edited_by_is_admin: false })
  })
})
