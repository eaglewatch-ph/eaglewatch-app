import { describe, it, expect, vi, beforeEach } from 'vitest'

// Guard sound-off detail page. Row-scoped RLS now decides which sound-offs an SA / supervisor can open (own sites,
// alias-aware, head scope, coverage): the page must not second-guess it with a user_id-only assignment check, must
// not treat 'supervisor' as admin, and an out-of-scope id (RLS returns no row) is a 404.

let viewerRoles: string[] = []
let record: Record<string, unknown> | null = null
let assignmentReads = 0

// The page reads ACTIVE roles through getMyActiveRoles (#2093); the viewer in these tests is an active account.
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
  getMyActiveRoles: vi.fn(async () => viewerRoles),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      if (table === 'detachment_supervisors') assignmentReads++
      const result =
        table === 'profiles' ? { data: { roles: viewerRoles }, error: null }
        : table === 'guard_soundoffs' ? { data: record, error: null }
        : { data: [], error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain,
      })
      return chain
    },
  })),
}))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ SetBreadcrumbs: () => null }))

import GuardSoundoffDetail from '../[id]/page'

const VISIBLE = {
  id: 'so-1', guard_id: 'g-1', submitted_by: 'u-other', type: 'start', shift: 'DS', hours_rendered: null,
  detachment_id: 'd-1', submitted_at: '2026-11-10T00:00:00Z', photo_url: null, photo_lost_at: null,
  latitude: null, longitude: null, edit_reason_code: null, edit_reason_detail: null,
  employees: { id: 'g-1', full_name: 'Test Guard', guard_code: 'G1', detachment_id: 'd-1' },
  detachments: { name: 'Store One', client_id: 'c-1', clients: { name: 'McDonalds' } },
}
const params = { params: Promise.resolve({ id: 'so-1' }) }
async function outcome(): Promise<string> {
  try { await GuardSoundoffDetail(params) } catch (e) { return e instanceof Error ? e.message : String(e) }
  return 'rendered'
}

beforeEach(() => { viewerRoles = []; record = VISIBLE; assignmentReads = 0 })

describe('guard sound-off detail page scope', () => {
  it('a pure supervisor RLS lets through can open it (supervisor is staff, not admin)', async () => {
    viewerRoles = ['guard', 'supervisor']
    expect(await outcome()).toBe('rendered')
  })

  it('an SA whose scope comes from an alias / store / head arm is not redirected by a user_id-only assignment check', async () => {
    viewerRoles = ['sa'] // no 'supervisor' role to hide behind: the old branch read detachment_supervisors by user_id only
    expect(await outcome()).toBe('rendered')
    expect(assignmentReads).toBe(0) // the page no longer re-derives scope; RLS is the authority
  })

  it('an out-of-scope id (RLS returns no row) is a 404, not a redirect', async () => {
    viewerRoles = ['guard', 'supervisor', 'sa']
    record = null
    expect(await outcome()).toBe('notFound')
  })

  it('a plain guard is redirected', async () => {
    viewerRoles = ['guard']
    expect(await outcome()).toBe('redirect /dashboard')
  })

  it('the admin tier is admitted', async () => {
    viewerRoles = ['department_manager']
    expect(await outcome()).toBe('rendered')
  })
})
