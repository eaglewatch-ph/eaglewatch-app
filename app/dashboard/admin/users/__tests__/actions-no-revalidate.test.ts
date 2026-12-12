import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Manage Users actions must NOT revalidatePath: every caller
// router.refresh()es on success (UserActions, InlineLinkMatch,
// ClaimedAccountLink, BulkActionBar), and any revalidatePath in an action makes
// its response carry a second full render of the route. Each test drives the
// SUCCESS path and asserts the ok result, so a never-reached success can't pass
// vacuously.

const mocks = vi.hoisted(() => ({ revalidatePath: vi.fn(), empUserId: null as string | null }))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  requireUserEditPermission: vi.fn(async () => undefined),
  authorizeUserEdit: vi.fn(async () => ({
    actorId: 'u1', actorIsSuperAdmin: false, targetFound: true, targetRoles: ['guard'], targetStatus: 'pending',
  })),
}))
// The contact-number replace gate (HR edit) is not under test here: a stand-in so the link never reaches the real session lookup.
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canEditSection: () => true }))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadOneEmployeePii: vi.fn(async () => ({ contact_number: null, email: null, emails: [] })),
}))
vi.mock('@/lib/employees/link-defaults', () => ({
  resolveLinkDefaults: () => ({}),
  fetchSupervisorTitles: async () => [],
}))

// Chainable, thenable query builder: every method returns the builder;
// awaiting it (or .single()/.maybeSingle()) resolves to rows that satisfy each
// action's pre-checks (an active, unlinked guard employee; a profile with roles).
function makeClient() {
  const row = {
    id: 'emp-1', guard_code: 'G-001', user_id: mocks.empUserId, linked_user_ids: [], full_name: 'A B', employee_type: 'guard',
    status: 'active', position: null, employment_type: null, first_name: null, middle_name: null,
    last_name: null, suffix: null, roles: ['guard'], email: 'a@b.c', profile_form_submitted_at: null,
  }
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'is', 'or', 'ilike', 'contains', 'containedBy', 'order', 'limit']) {
    q[m] = () => q
  }
  q.single = async () => ({ data: row, error: null })
  q.maybeSingle = async () => ({ data: row, error: null })
  q.then = (resolve: (v: unknown) => unknown) => resolve({ data: [row], error: null })
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => q,
    rpc: async () => ({ data: null, error: null }),
    storage: { from: () => ({ remove: async () => ({ error: null }) }) },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    ...makeClient(),
    // link_account_to_employee / delete_pending_account: the one database step behind link and delete.
    rpc: async () => ({ data: { status: 'ok', granted_roles: [], email: null }, error: null }),
    auth: { admin: { deleteUser: async () => ({ error: null }), getUserById: async () => ({ data: { user: null }, error: null }) } },
  }),
}))

import {
  updateUserRoles, linkEmployeeByGuardCode, unlinkEmployee, resetProfileSetup, deleteUserAccount,
} from '../actions'

beforeEach(() => {
  mocks.revalidatePath.mockClear()
  mocks.empUserId = null
})

describe('users actions — no revalidatePath (callers router.refresh)', () => {
  const cases: Array<[string, () => Promise<unknown>, unknown]> = [
    ['updateUserRoles', () => updateUserRoles('u2', ['guard'], ['guard']), {}],
    ['linkEmployeeByGuardCode (new link)', () => linkEmployeeByGuardCode('u2', 'G-001'), { ok: true, data: { outcome: 'linked', roles: [] } }], // the roles the database step granted
    ['unlinkEmployee', () => unlinkEmployee('u2'), {}],
    ['resetProfileSetup', () => resetProfileSetup('u2'), {}],
    ['deleteUserAccount', () => deleteUserAccount('u2'), {}],
  ]
  it.each(cases)('%s', async (_name, run, expected) => {
    expect(await run()).toEqual(expected)
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('linkEmployeeByGuardCode (already linked, idempotent no-op)', async () => {
    // The employee row already carries this user as primary: the early-return branch.
    mocks.empUserId = 'u2'
    expect(await linkEmployeeByGuardCode('u2', 'G-001')).toEqual({ ok: true, data: { outcome: 'already_linked', roles: ['guard'] } })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})
