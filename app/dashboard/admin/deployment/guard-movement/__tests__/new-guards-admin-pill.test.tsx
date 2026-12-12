import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, findElement, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'

// The Admin pill on the New Guards pipeline follows the admin TIER
// (admin | super_admin | department_manager), not only the 'admin' role
// mergeAdminRoles injects.

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db.client) }))
vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isSuperAdmin: true })),
  canEditSection: () => true,
  canActOnAutoFiledResignation: () => false,
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: vi.fn(async () => new Map()) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08' }))
vi.mock('@/components/nav/GuardMovementTabBarLive', () => ({ default: () => null }))
vi.mock('@/components/movements/GuardMovementFilterControls', () => ({ default: () => null }))
vi.mock('../new-guards/NewGuardsNewItemsBanner', () => ({ NewGuardsNewItemsBanner: () => null }))
vi.mock('../new-guards/NewGuardsTabContent', () => ({ default: function NewGuardsTabContent() { return null } }))

import Page from '../new-guards/page'
import NewGuardsTabContent from '../new-guards/NewGuardsTabContent'

beforeEach(() => {
  db = createFakeProfilesDb(
    [
      { id: 'u-super', roles: ['super_admin'] },
      { id: 'u-dm', roles: ['department_manager'] },
      { id: 'u-sup', roles: ['supervisor'] },
    ],
    {
      employees: [{ id: 'g-1', full_name: 'Guard One', status: 'new_guard', detachment_id: 'd-1', created_at: '2026-10-01T00:00:00Z' }],
      guard_movement_reports: [{
        id: 'm-1', guard_id: 'g-1', detachment_id: 'd-1', movement_type: 'new_guard', review_status: 'acknowledged',
        submitted_by: 'u-super', reviewer_id: 'u-dm', edited_by: 'u-sup', effective_date: '2026-10-01',
      }],
    },
  )
})

describe('New Guards admin pill', () => {
  it('looks profiles up by overlapping exactly the three tier roles', async () => {
    await Page({ searchParams: Promise.resolve({}) })
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('flags a super_admin submitter and a department_manager reviewer (no admin role) as admin, not a supervisor editor', async () => {
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const content = findElement(tree, (el) => el.type === NewGuardsTabContent)
    expect(content).not.toBeNull()
    const rows = Object.values(content!.props).flat().filter((v: any) => v && typeof v === 'object' && 'submitted_by_admin' in v) as any[]
    expect(rows[0]).toMatchObject({ submitted_by_admin: true, reviewer_is_admin: true, edited_by_is_admin: false })
  })

  it('chunks the filed-by lookups: 60 distinct submitters never ride one .in(), and every chunk\'s admin result is merged', async () => {
    // A filed-by id list past one chunk (50) used to go out as a single .in() (URL-truncation risk, CLAUDE.md hard rule).
    const n = 60
    const ids = Array.from({ length: n }, (_, i) => `u-${i}`)
    db = createFakeProfilesDb(
      ids.map((id) => ({ id, roles: ['super_admin'] })),
      {
        employees: ids.map((_, i) => ({ id: `g-${i}`, full_name: `Guard ${i}`, status: 'new_guard', detachment_id: 'd-1', created_at: '2026-10-01T00:00:00Z' })),
        guard_movement_reports: ids.map((id, i) => ({
          id: `m-${i}`, guard_id: `g-${i}`, detachment_id: 'd-1', movement_type: 'new_guard', review_status: 'acknowledged',
          submitted_by: id, reviewer_id: null, edited_by: null, effective_date: '2026-10-01',
        })),
      },
    )
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const inSizes = db.profileCalls.flat().filter((c) => c[0] === 'in').map((c) => (c[2] as unknown[]).length)
    expect(inSizes.length).toBeGreaterThan(1)
    expect(Math.max(...inSizes)).toBeLessThanOrEqual(50)
    expect(db.rolesFilterArgs('overlaps')).toHaveLength(2)
    // The employee-name lookup (.in('user_id', …)) is batched too: its batches cover all 60 ids, at most 50 each.
    const empIn = (db.tableCalls.employees ?? []).flat().filter((c) => c[0] === 'in' && c[1] === 'user_id').map((c) => c[2] as string[])
    expect(empIn.length).toBeGreaterThan(1)
    expect(Math.max(...empIn.map((b) => b.length))).toBeLessThanOrEqual(50)
    expect(new Set(empIn.flat())).toEqual(new Set(ids))
    const content = findElement(tree, (el) => el.type === NewGuardsTabContent)
    const rows = Object.values(content!.props).flat().filter((v: any) => v && typeof v === 'object' && 'submitted_by_admin' in v) as any[]
    expect(rows.filter((r) => r.submitted_by_admin)).toHaveLength(n)
  })
})
