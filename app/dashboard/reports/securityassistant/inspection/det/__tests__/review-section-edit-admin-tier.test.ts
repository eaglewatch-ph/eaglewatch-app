import { describe, it, expect, vi, beforeEach } from 'vitest'

// Both detachment-inspection review actions (McDonald's DET + Planet Sports DET) gate on
// requireAdminSectionEdit('reports-sa', …): the admin TIER (admin / super_admin /
// department_manager) AND write access to the calling page's section. The REAL getAdminAccess()
// + gate run; only the data layer is faked. The profiles below carry NO injected 'admin' role for
// the DM / Super cases, so a literal roles.includes('admin') gate goes red on them, and an
// isAdminRole-only gate goes red on the write-restricted classified admin.

const h = vi.hoisted(() => ({
  user: { id: 'u-1' } as { id: string } | null,
  profile: null as null | { roles: string[]; admin_classifications?: string[] },
  restrictions: [] as { classification: string; section_key: string; restricted_action: string }[],
  updates: [] as { table: string; payload: Record<string, unknown>; id: unknown }[],
}))

vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => h.user),
  // getAdminAccess grants nothing to a non-active profile (#1433): these viewers are active accounts.
  getMyProfile: vi.fn(async () => (h.profile ? { status: 'active', ...h.profile } : h.profile)),
  getMyProfileRead: vi.fn(async () => ({ profile: h.profile ? { status: 'active', ...h.profile } : h.profile, readFailed: false })),
  requireUser: vi.fn(),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: h.user } }) },
    from: (table: string) => {
      if (table === 'admin_section_restrictions') return { select: async () => ({ data: h.restrictions, error: null }) }
      if (table === 'profiles') {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: h.profile }), maybeSingle: async () => ({ data: h.profile }) }) }) }
      }
      return {
        update: (payload: Record<string, unknown>) => ({
          eq: async (_col: string, id: unknown) => { h.updates.push({ table, payload, id }); return { error: null } },
        }),
      }
    },
  })),
}))
vi.mock('@/lib/supabase/idempotency', () => ({ isDuplicateClientSubmission: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))

import { reviewSAInspectionDet as reviewMcdo } from '../actions'
import { reviewSAInspectionDet as reviewPs } from '@/app/dashboard/reports/securityassistant/planet-sports/inspection/det/actions'

const ACTIONS = [
  { name: "McDonald's DET", review: reviewMcdo, table: 'sa_inspections_det' },
  { name: 'Planet Sports DET', review: reviewPs, table: 'sa_inspections_planet_sports_det' },
] as const

function form(): FormData {
  const fd = new FormData()
  fd.set('review_status', 'reviewed')
  fd.set('reviewer_notes', ' looks fine ')
  return fd
}

beforeEach(() => {
  h.user = { id: 'u-1' }
  h.profile = null
  h.restrictions = []
  h.updates = []
})

describe.each(ACTIONS)('$name review action: section-edit gate', ({ review, table }) => {
  it.each([[['department_manager']], [['super_admin']]])('admits a %j-only reviewer (no admin bit), even past a restriction on their section', async (roles) => {
    h.profile = { roles }
    // Tier members bypass classification, so this matrix row must not reach them.
    h.restrictions = [{ classification: 'operations', section_key: 'reports-sa', restricted_action: 'write' }]
    expect(await review('r-1', {}, form())).toEqual({ success: true })
    expect(h.updates).toEqual([{ table, payload: { review_status: 'reviewed', reviewer_notes: 'looks fine' }, id: 'r-1' }])
  })

  it('admits a plain admin whose classification is unrestricted', async () => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations'] }
    expect(await review('r-1', {}, form())).toEqual({ success: true })
    expect(h.updates).toHaveLength(1)
  })

  it.each(['write', 'all'])('refuses a classified admin with a %s restriction on reports-sa, no update', async (action) => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations'] }
    h.restrictions = [{ classification: 'operations', section_key: 'reports-sa', restricted_action: action }]
    expect(await review('r-1', {}, form())).toEqual({ error: 'Read-only access for your classification' })
    expect(h.updates).toEqual([])
  })

  it('keys on the calling page\'s section: a restriction on reports-supervisor does not block it', async () => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations'] }
    h.restrictions = [{ classification: 'operations', section_key: 'reports-supervisor', restricted_action: 'write' }]
    expect(await review('r-1', {}, form())).toEqual({ success: true })
  })

  it('a read-only restriction on another classification does not block a classification that is free to write', async () => {
    h.profile = { roles: ['admin'], admin_classifications: ['operations', 'accounting'] }
    h.restrictions = [{ classification: 'accounting', section_key: 'reports-sa', restricted_action: 'write' }]
    expect(await review('r-1', {}, form())).toEqual({ success: true })
  })

  it.each([[['supervisor']], [['sa']], [['guard']], [['supervisor', 'sa']]])('refuses non-admin %j, no update', async (roles) => {
    h.profile = { roles }
    expect(await review('r-1', {}, form())).toEqual({ error: 'Only admins can review inspections' })
    expect(h.updates).toEqual([])
  })

  it('refuses a signed-out caller, no update', async () => {
    h.user = null
    expect(await review('r-1', {}, form())).toEqual({ error: 'Not signed in' })
    expect(h.updates).toEqual([])
  })
})
