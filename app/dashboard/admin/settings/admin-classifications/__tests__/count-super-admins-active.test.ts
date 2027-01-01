// countSuperAdmins counts only ACTIVE super_admins (issue #2119): an inactive or pending one passes no database gate.
import { describe, it, expect, vi } from 'vitest'

const calls: Array<[string, ...unknown[]]> = []
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeClient() }))
function fakeClient() {
    const q: Record<string, unknown> = {}
    q.from = (t: string) => { calls.push(['from', t]); return q }
    q.select = (...a: unknown[]) => { calls.push(['select', ...a]); return q }
    q.contains = (...a: unknown[]) => { calls.push(['contains', ...a]); return q }
    q.or = (...a: unknown[]) => { calls.push(['or', ...a]); return q }
    q.order = () => Promise.resolve({ data: [
      { id: 'a', full_name: 'Gone Admin', email: 'g@x.ph', roles: ['admin'], status: 'inactive', admin_classifications: [], manager_classifications: [] },
      { id: 'b', full_name: 'Live Admin', email: 'l@x.ph', roles: ['admin'], status: 'active', admin_classifications: [], manager_classifications: [] },
    ], error: null })
    q.eq = (...a: unknown[]) => { calls.push(['eq', ...a]); return Promise.resolve({ count: 3, error: null }) }
    return q
}

import { countSuperAdmins, listAdminUsers } from '../queries'

describe('countSuperAdmins', () => {
  it('filters on the super_admin role AND status = active', async () => {
    expect(await countSuperAdmins()).toBe(3)
    expect(calls).toContainEqual(['contains', 'roles', ['super_admin']])
    expect(calls).toContainEqual(['eq', 'status', 'active'])
  })
})

describe('listAdminUsers', () => {
  // #2230: the Access control directory tags a deactivated admin from this status; dropping it from the read shows one as active.
  it('selects and returns each account status', async () => {
    const rows = await listAdminUsers()
    expect(calls.find((c) => c[0] === 'select' && String(c[1]).includes('roles'))?.[1]).toMatch(/\bstatus\b/)
    expect(rows.map((r) => [r.id, r.status])).toEqual([['a', 'inactive'], ['b', 'active']])
  })
})
