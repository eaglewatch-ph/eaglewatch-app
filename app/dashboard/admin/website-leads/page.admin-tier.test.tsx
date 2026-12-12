import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeProfilesDb, findElement, sortedCopy, TIER_SORTED } from '@/lib/__tests__/helpers/fake-profiles-db'

// The "assign to" dropdown lists the admin TIER (admin | super_admin |
// department_manager), not only profiles carrying the injected 'admin' role.

let db: ReturnType<typeof createFakeProfilesDb>
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db.client) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ userId: 'u-viewer', isSuperAdmin: true, isDepartmentManager: false })),
  canEditSection: (_access: unknown, section: string) => section === 'website-leads',
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-08T00:00:00Z') }))
vi.mock('./WebsiteLeadsClient', () => ({ default: function WebsiteLeadsClient() { return null } }))

import Page from './page'
import WebsiteLeadsClient from './WebsiteLeadsClient'

beforeEach(() => {
  db = createFakeProfilesDb([
    { id: 'u-admin', roles: ['admin'], full_name: 'Ada Admin' },
    { id: 'u-super', roles: ['super_admin'], full_name: 'Sam Super' },
    { id: 'u-dm', roles: ['department_manager'], full_name: 'Dee Manager' },
    { id: 'u-sup', roles: ['supervisor'], full_name: 'Sue Supervisor' },
  ])
})

describe('website leads assignable admins', () => {
  it('passes the Website Leads edit flag (not just the manager tier) to the client', async () => {
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const client = findElement(tree, (el) => el.type === WebsiteLeadsClient)
    expect(client!.props.canEdit).toBe(true)
  })


  it('looks profiles up by overlapping exactly the three tier roles', async () => {
    await Page({ searchParams: Promise.resolve({}) })
    const asked = db.rolesFilterArgs('overlaps')
    expect(asked).toHaveLength(1)
    expect(sortedCopy(asked[0])).toEqual(TIER_SORTED)
    expect(db.rolesFilterArgs('contains')).toEqual([])
  })

  it('offers a super_admin / department_manager who carries no admin role, not a supervisor', async () => {
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const client = findElement(tree, (el) => el.type === WebsiteLeadsClient)
    expect(client).not.toBeNull()
    expect(client!.props.admins.map((a: { id: string }) => a.id).sort()).toEqual(['u-admin', 'u-dm', 'u-super'])
  })
})
