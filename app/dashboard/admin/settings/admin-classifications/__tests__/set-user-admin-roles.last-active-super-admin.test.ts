// setUserAdminRoles must refuse a change that leaves no ACTIVE Super Admin (issue #2119, the app-side twin of trg_super_admin_floor), before
// it writes anything: the last active one losing the role, with an inactive Super Admin lying around (the count is active-only).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mocks = vi.hoisted(() => ({
  before: { roles: ['admin', 'super_admin'] as string[], admin_classifications: [] as string[], status: 'active' },
  activeCount: 1,
  update: vi.fn(),
  selfSignup: { data: false as unknown, error: null as unknown },
  markerCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  updateError: null as unknown,
}))
function chain(): Record<string, unknown> {
  return {
    eq: () => chain(),
    single: async () => ({ data: { ...mocks.before, email: 'u1@example.invalid' }, error: null }),
    maybeSingle: async () => ({ data: null, error: null }),
  }
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => chain(),
      update: (patch: unknown) => { mocks.update(patch); return { eq: async () => ({ error: mocks.updateError }) } },
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => { mocks.markerCalls.push({ fn, args }); return mocks.selfSignup },
  }),
}))
vi.mock('../queries', () => ({
  countSuperAdmins: async () => mocks.activeCount,
  listAdminUsers: async () => [],
  listRestrictions: async () => [],
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSettingsEdit: async () => ({ userId: 'caller', isSuperAdmin: true }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { admin_rbac: { user_roles_updated: 'x' } } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { setUserAdminRoles } from '../actions'
import type { AdminClassification } from '@/lib/admin-rbac/sections'

const OPS: AdminClassification[] = ['operations']

const demote = { admin: true, superAdmin: false, departmentManager: false, classifications: OPS }
beforeEach(() => {
  mocks.update.mockReset()
  mocks.before = { roles: ['admin', 'super_admin'], admin_classifications: [], status: 'active' }
  mocks.activeCount = 1
  mocks.selfSignup = { data: false, error: null }
  mocks.markerCalls = []
  mocks.updateError = null
})

describe('setUserAdminRoles: the last ACTIVE Super Admin', () => {
  it('refuses demoting the last active Super Admin (another admin is the caller), and writes nothing', async () => {
    const res = await setUserAdminRoles('u1', demote)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/last active Super Admin/)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('allows it when a second ACTIVE Super Admin exists', async () => {
    mocks.activeCount = 2
    const res = await setUserAdminRoles('u1', demote)
    expect(res.ok).toBe(true)
    expect(mocks.update).toHaveBeenCalled()
  })

  it.each(['inactive', 'pending'])('allows demoting a Super Admin that is already %s (it was not holding the floor up)', async (status) => {
    mocks.before = { roles: ['admin', 'super_admin'], admin_classifications: [], status }
    const res = await setUserAdminRoles('u1', { ...demote, confirmActivation: true })
    expect(res.ok).toBe(true)
  })

  it('does not block keeping the last active Super Admin as one', async () => {
    const res = await setUserAdminRoles('u1', { admin: true, superAdmin: true, departmentManager: false, classifications: OPS })
    expect(res.ok).toBe(true)
  })
})

// Catches (#3351 R1-B1): the grant activating a PENDING login a stranger may hold the password of (the case the account link refuses as self_signup),
// because an office-staff claim never goes through the link.
describe('setUserAdminRoles: activating a pending login', () => {
  const grant = { admin: true, superAdmin: false, departmentManager: false, classifications: OPS, confirmActivation: true }
  beforeEach(() => { mocks.before = { roles: [], admin_classifications: [], status: 'pending' } })

  it('refuses a pending login that carries the self sign-up marker, and writes nothing', async () => {
    mocks.selfSignup = { data: true, error: null }
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/can't be activated safely/)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // Catches (#3351 R2-B3): a failed lookup telling the admin the login is unsafe and to delete it.
  it('refuses when the marker cannot be read, saying it could not be verified (no delete advice)', async () => {
    mocks.selfSignup = { data: null, error: { message: 'boom' } }
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    if (!res.ok) { expect(res.error).toMatch(/could not be verified/); expect(res.error).not.toMatch(/Delete/) }
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // Catches (#3351 R3-B1): the marker asked by an Auth email read a moment earlier: an email change in between made it answer false ("safe") for an
  // address no Auth row holds any more. Asked by the immutable user id, there is no address to go stale.
  it('asks the marker by user id, never by email', async () => {
    mocks.selfSignup = { data: true, error: null }
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    expect(mocks.markerCalls).toEqual([{ fn: 'auth_login_is_self_signup_by_id', args: { p_uid: 'u1' } }])
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // An unknown Auth user answers NULL; anything that is not a boolean is "could not be verified", never "safe".
  it.each([
    ['no Auth user (NULL)', { data: null, error: null }],
    ['a non-boolean answer', { data: 'false', error: null }],
  ])('refuses with %s, and writes nothing', async (_n, answer) => {
    mocks.selfSignup = answer
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/could not be verified/)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // Catches (#3351 R2-B2): reactivating an INACTIVE login that carries the marker without asking it.
  it('refuses an inactive login that carries the marker', async () => {
    mocks.before = { roles: [], admin_classifications: [], status: 'inactive' }
    mocks.selfSignup = { data: true, error: null }
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/can't be activated safely/)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  // Catches (#3351 R4-B2): an Auth email change landing between the marker check (false) and the activating write; the database refuses the write
  // (trigger EWA01, #3361 R1-F1: its own code, EWS01 is the sound-off clash) and the admin must get the unsafe-login message, not a raw database error.
  it('maps the database refusal of the activating write to the unsafe-login message', async () => {
    mocks.updateError = { code: 'EWA01', message: 'activation_self_signup_refused' }
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/can't be activated safely/)
  })

  // Catches (#3361 R1-B2): the Auth email going blank between the marker check and the write (trigger EWA02, evidence missing) producing the
  // reset / permanent-delete advice; it must read as "could not be verified, try again".
  it('maps the trigger missing-evidence refusal to the could-not-be-verified message, never the delete advice', async () => {
    mocks.updateError = { code: 'EWA02', message: 'activation_self_signup_unverified' }
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toMatch(/could not be verified/)
      expect(res.error).not.toMatch(/can't be activated safely/)
    }
  })

  it('activates a pending login without the marker', async () => {
    const res = await setUserAdminRoles('u1', grant)
    expect(res.ok).toBe(true)
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'active' }))
  })

  it('does not ask the marker for a login that is already active', async () => {
    mocks.before = { roles: [], admin_classifications: [], status: 'active' }
    mocks.selfSignup = { data: true, error: null }
    expect((await setUserAdminRoles('u1', grant)).ok).toBe(true)
  })
})

// Catches (#3528): a department edit on a Deactivated / Pending / Rejected admin silently turned the account's access back on. A role save
// that would activate an account needs the caller's explicit opt-in; without it nothing is written (roles included).
describe('setUserAdminRoles: a role save never turns access on silently', () => {
  const edit = { admin: true, superAdmin: false, departmentManager: false, classifications: OPS }

  it.each(['inactive', 'pending', 'rejected'])('refuses a %s admin edit without the opt-in, and writes nothing', async (status) => {
    mocks.before = { roles: ['admin'], admin_classifications: [], status }
    const res = await setUserAdminRoles('u1', edit)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/turn this account's access back on/)
    if (!res.ok) expect(res).toHaveProperty('needsConfirmation', true)
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.markerCalls).toEqual([])
  })

  it.each(['inactive', 'pending', 'rejected'])('with the opt-in a %s admin edit saves and activates (the owner-confirmed path)', async (status) => {
    mocks.before = { roles: ['admin'], admin_classifications: [], status }
    const res = await setUserAdminRoles('u1', { ...edit, confirmActivation: true })
    expect(res.ok).toBe(true)
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ roles: ['admin'], status: 'active' }))
  })

  it('saves an active admin edit without the opt-in, still active (no status written)', async () => {
    mocks.before = { roles: ['admin'], admin_classifications: [], status: 'active' }
    const res = await setUserAdminRoles('u1', edit)
    expect(res.ok).toBe(true)
    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.update.mock.calls[0][0]).not.toHaveProperty('status')
  })

  it('needs no opt-in when the save does not change status (an inactive account losing its last admin role)', async () => {
    mocks.before = { roles: ['admin'], admin_classifications: ['operations'], status: 'inactive' }
    const res = await setUserAdminRoles('u1', { admin: false, superAdmin: false, departmentManager: false, classifications: [] })
    expect(res.ok).toBe(true)
    expect(mocks.update.mock.calls[0][0]).not.toHaveProperty('status')
  })
})
