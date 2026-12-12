import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'
import type { RequestRecordsParams } from './records-params'

// The "Admin" submitter badge follows the admin TIER (admin | super_admin |
// department_manager), not only the 'admin' role mergeAdminRoles injects.

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db.client) }))
vi.mock('@/lib/movements/resolve-user-names', () => ({ resolveUserNames: vi.fn(async () => new Map()) }))
vi.mock('./queries', () => ({ getCoguardVoteSummaries: vi.fn(async () => new Map()) }))

import { loadRequestRecords } from './records-query'

const params: RequestRecordsParams = {
  q: '', type: '', status: '', startDate: '', endDate: '', page: 1, pageSize: 50, sort: null,
} as never

const raw = (id: string, filer: string) => ({
  id, request_type: 'vacation_leave', status: 'pending', subject_guard_id: 'g-1',
  detachment_id: 'd-1', start_date: '2026-10-10', filed_at: '2026-10-08T00:00:00Z',
  created_at: '2026-10-08T00:00:00Z', date_submitted: '2026-10-08', filing_supervisor_id: filer,
})

beforeEach(() => {
  db = createFakeProfilesDb(
    [
      { id: 'u-super', roles: ['super_admin'] },
      { id: 'u-dm', roles: ['department_manager'] },
      { id: 'u-sup', roles: ['supervisor'] },
    ],
    { v_guard_request_queue: [raw('r-1', 'u-super'), raw('r-2', 'u-dm'), raw('r-3', 'u-sup')] },
  )
})

describe('loadRequestRecords admin badge', () => {
  it('looks profiles up by overlapping exactly the three tier roles', async () => {
    await loadRequestRecords({ params, scopeIds: ['d-1'] })
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked.length).toBeGreaterThan(0)
    for (const a of asked) expect(sortedCopy(a)).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('badges a super_admin / department_manager submitter (no admin role) as admin, not a supervisor', async () => {
    const { rows } = await loadRequestRecords({ params, scopeIds: ['d-1'] })
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.submitted_by_admin]))
    expect(byId).toEqual({ 'r-1': true, 'r-2': true, 'r-3': false })
  })
})
