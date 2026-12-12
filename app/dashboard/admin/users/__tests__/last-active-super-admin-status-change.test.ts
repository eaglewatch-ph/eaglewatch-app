// The Manage Users actions that move an account off 'active' (unlink and reset set it back to pending) must refuse the LAST ACTIVE Super
// Admin before touching anything (issue #2119, the app-side twin of trg_super_admin_floor). Delete is not here: it goes through the
// delete_pending_account RPC, which deletes only a PENDING account (refused_active), so it can never remove an active Super Admin.
// unlinkEmployee reads the profile itself; resetProfileSetup (one locked reset_profile_setup RPC since #2500) runs the same refusal from the
// REAL permission gate's snapshot (authorizeUserEdit), so "nothing written" there means the RPC is never called.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  profile: { roles: ['admin', 'super_admin'] as string[], status: 'active' as string, email: 'x@pgtap.invalid' },
  activeCount: 1,
  profileMissing: false,
  readError: null as { message: string } | null,
  countThrows: false,
  writes: [] as string[],
  deleteUser: vi.fn(async () => ({ error: null })),
  rpc: vi.fn(async () => ({ data: { status: 'ok' }, error: null })),
}))

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`) } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => new Proxy({}, { get: () => 'x' }) }) }),
}))
// unlinkEmployee's gate is stubbed; resetProfileSetup uses the real authorizeUserEdit (the snapshot the refusal reads).
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>()
  return {
    ...actual,
    requireAdmin: vi.fn(async () => undefined),
    requireUserEditPermission: vi.fn(async () => undefined),
  }
})
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: vi.fn(async () => ({})) }))
vi.mock('@/lib/employees/link-defaults', () => ({ resolveLinkDefaults: () => ({}), fetchSupervisorTitles: async () => [] }))
vi.mock('@/app/dashboard/admin/settings/admin-classifications/queries', () => ({ countSuperAdmins: async () => { if (mocks.countThrows) throw new Error('count failed'); return mocks.activeCount } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'caller-sa' } } }) },
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.contains = () => q
      q.update = () => { mocks.writes.push(`update:${table}`); return q }
      // the gate's caller read: an active Super Admin
      q.single = async () => ({ data: { roles: ['admin', 'super_admin'], status: 'active' }, error: null })
      q.maybeSingle = async () => ({ data: mocks.profileMissing || mocks.readError ? null : mocks.profile, error: mocks.readError })
      // awaited directly (employee link reads/updates): no rows, no error
      q.then = (res: (v: unknown) => unknown) => res({ data: [], error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ rpc: mocks.rpc, auth: { admin: { deleteUser: mocks.deleteUser } } }),
}))

import { unlinkEmployee, resetProfileSetup } from '../actions'

beforeEach(() => {
  mocks.profile = { roles: ['admin', 'super_admin'], status: 'active', email: 'x@pgtap.invalid' }
  mocks.activeCount = 1
  mocks.profileMissing = false
  mocks.readError = null
  mocks.countThrows = false
  mocks.writes = []
  mocks.deleteUser.mockClear()
  mocks.rpc.mockClear()
})

type Res = { error?: string }
const CANT_CHECK = /Couldn't check whether this is the last active Super Admin/

// Per action: what "went ahead" and "nothing written" observably mean, and how a failed / empty profile read surfaces.
describe.each([
  {
    name: 'unlinkEmployee',
    run: (): Promise<Res> => unlinkEmployee('u1'),
    wentAhead: (res: Res) => expect(res.error).toBeUndefined(),
    wroteNothing: () => expect(mocks.writes).toEqual([]),
    readErrorText: CANT_CHECK,
    // a successful empty read is a non-Super-Admin: proceeds
    missingProfile: (res: Res) => expect(res.error).toBeUndefined(),
  },
  {
    name: 'resetProfileSetup',
    run: (): Promise<Res> => resetProfileSetup('u1'),
    wentAhead: (res: Res) => { expect(res.error).toBeUndefined(); expect(mocks.rpc).toHaveBeenCalledTimes(1) },
    wroteNothing: () => expect(mocks.rpc).not.toHaveBeenCalled(),
    // the gate itself fails closed on a failed target read, before the refusal runs
    readErrorText: /Could not verify the account/,
    // retargeted: the gate reports an absent profile and the action stops there with the fixed "gone" text (no RPC)
    missingProfile: (res: Res) => { expect(res.error).toMatch(/no longer exists/); expect(mocks.rpc).not.toHaveBeenCalled() },
  },
])('$name and the last active Super Admin', ({ run, wentAhead, wroteNothing, readErrorText, missingProfile }) => {
  it('refuses the last active Super Admin and writes nothing', async () => {
    const res = await run()
    expect(res.error).toMatch(/last active Super Admin/)
    expect(mocks.writes).toEqual([])
    wroteNothing()
    expect(mocks.deleteUser).not.toHaveBeenCalled()
  })

  it('goes ahead when a second active Super Admin exists', async () => {
    mocks.activeCount = 2
    wentAhead(await run())
  })

  it('goes ahead for a Super Admin that is already inactive (the active count is still 1)', async () => {
    mocks.profile = { roles: ['admin', 'super_admin'], status: 'inactive', email: 'x@pgtap.invalid' }
    wentAhead(await run())
  })

  it('fails closed when the profile read errors (no write, no auth delete)', async () => {
    mocks.readError = { message: 'boom' }
    const res = await run()
    expect(res.error).toMatch(readErrorText)
    expect(mocks.writes).toEqual([])
    wroteNothing()
    expect(mocks.deleteUser).not.toHaveBeenCalled()
  })

  it('a missing profile (read succeeded, no row) is not a Super Admin: not refused', async () => {
    mocks.profileMissing = true
    const res = await run()
    expect(res.error ?? '').not.toMatch(/last active Super Admin/)
    missingProfile(res)
  })

  it('fails closed when the active Super Admin count cannot be read', async () => {
    mocks.countThrows = true
    const res = await run()
    expect(res.error).toMatch(CANT_CHECK)
    expect(mocks.writes).toEqual([])
    wroteNothing()
    expect(mocks.deleteUser).not.toHaveBeenCalled()
  })

  it('goes ahead for a non-Super-Admin', async () => {
    mocks.profile = { roles: ['supervisor'], status: 'active', email: 'x@pgtap.invalid' }
    wentAhead(await run())
  })
})
