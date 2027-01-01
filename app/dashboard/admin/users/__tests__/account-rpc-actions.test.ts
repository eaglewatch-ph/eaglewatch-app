// Link by guard code and Delete are each ONE database step now (link_account_to_employee / delete_pending_account):
// the actions only gate, compute and report. These tests drive the real actions (and the real permission gate where
// noted) against an in-memory fake of both Supabase clients; the admin client's rpc is a spy. Every refusal text is
// a fixed sentence, never the exception's own text (hard rule h14).
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const mocks = vi.hoisted(() => ({
  db: {} as Record<string, Row[]>,
  callerId: 'admin-1',
  gate: vi.fn(),
  realGate: false,
  rpc: vi.fn(),
  createAdminClient: vi.fn(),
  hasAdmin: true,
  writes: [] as string[],
  failReadOfProfile: null as string | null,   // a profiles read filtered by this id answers with an error
  lostRead: null as string | null,   // a read with this `column=value` filter answers like a lost connection in supabase-js
  audit: vi.fn(async () => undefined),
  authUser: null as Record<string, unknown> | null,   // what auth.admin.getUserById answers (null = no such user)
  authLookupThrows: false,
  canEditHr: true,
}))

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`) } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/sa-scope/head', () => ({
  getHeadClientIds: vi.fn().mockResolvedValue([]),
  loadHeadStores: vi.fn().mockResolvedValue([]),
  loadHeadDetachmentIds: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { user: { employee: { link: 'user.employee.link', unlink: 'x' }, account: { delete: 'user.account.delete' }, profile: { reset: 'x' }, role: { grant: 'x', revoke: 'x' } } },
}))
// The Human Resources edit gate: a stand-in (mocks.canEditHr) so the link never reaches the real session lookup.
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canEditSection: () => mocks.canEditHr }))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadOneEmployeePii: vi.fn(async () => ({ contact_number: null, email: null, emails: [] })),
}))

// The gate: the real one when a test asks (mocks.realGate), else a controllable stand-in.
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>()
  return {
    ...actual,
    requireAdmin: vi.fn(async () => undefined),
    authorizeUserEdit: (id: string) => (mocks.realGate ? actual.authorizeUserEdit(id) : mocks.gate(id)),
  }
})

// Minimal in-memory query builder: eq / ilike / contains filters, maybeSingle / single / await. Any write is recorded.
function makeClient(opts: { hideFromUser?: boolean } = {}) {
  return {
    auth: { getUser: async () => ({ data: { user: { id: mocks.callerId } } }) },
    from: (table: string) => {
      const filters: Array<(r: Row) => boolean> = []
      const q: Record<string, unknown> = {}
      let eqId: unknown
      let lost = false
      const readError = () => (table === 'profiles' && mocks.failReadOfProfile !== null && eqId === mocks.failReadOfProfile ? { message: 'read failed' } : null)
      const rows = () =>
        (mocks.db[table] ?? []).filter((r) => !(opts.hideFromUser && r.hidden_from_user) && filters.every((f) => f(r)))
      q.select = () => q
      q.eq = (col: string, val: unknown) => { if (col === 'id') eqId = val; lost ||= mocks.lostRead === `${col}=${val}`; filters.push((r) => r[col] === val); return q }
      q.contains = (col: string, vals: unknown[]) => {
        lost ||= mocks.lostRead === `${col}=${vals}`
        filters.push((r) => Array.isArray(r[col]) && vals.every((v) => (r[col] as unknown[]).includes(v)))
        return q
      }
      // ilike as the link lookup uses it: an escaped literal, compared case-insensitively
      q.ilike = (col: string, pattern: string) => {
        filters.push((r) => typeof r[col] === 'string' && (r[col] as string).toLowerCase() === pattern.replace(/\\(.)/g, '$1').toLowerCase())
        return q
      }
      q.in = (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return q }
      for (const m of ['order', 'limit', 'is', 'or']) q[m] = () => q
      for (const m of ['update', 'insert', 'delete', 'upsert']) q[m] = () => { mocks.writes.push(`${table}.${m}`); return q }
      q.maybeSingle = async () => (readError() ? { data: null, error: readError() } : { data: rows()[0] ?? null, error: null })
      q.single = async () => (readError() ? { data: null, error: readError() } : { data: rows()[0] ?? null, error: null })
      q.then = (resolve: (v: unknown) => unknown) => resolve(lost ? { data: null, error: null, status: 0 } : { data: rows(), error: null })
      return q
    },
  }
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient({ hideFromUser: true }) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => mocks.hasAdmin,
  createAdminClient: () => {
    mocks.createAdminClient()
    return {
      ...makeClient(),
      rpc: mocks.rpc,
      auth: {
        admin: {
          deleteUser: async () => { mocks.writes.push('auth.admin.deleteUser'); return { error: null } },
          getUserById: async () => {
            if (mocks.authLookupThrows) throw new Error('auth down')
            return { data: { user: mocks.authUser }, error: null }
          },
        },
      },
    }
  },
}))

import { linkEmployeeByGuardCode, previewLinkByGuardCode, deleteUserAccount, bulkDeleteAccounts, resetProfileSetup, turnLoginBackOn } from '../actions'
import type { UserEditAuth } from '@/lib/auth'
import type { UserRole } from '@/types/auth'

const ACCT = 'acct-1'
const rowsOf = (...ids: string[]) => ids.map((id) => ({ id, formSubmittedAt: null }))
const gateResult = (extra: Partial<UserEditAuth> = {}): UserEditAuth => ({
  actorId: 'admin-1', actorIsSuperAdmin: false, targetFound: true, targetRoles: ['guard'], targetStatus: 'pending', ...extra,
})
const emp = (extra: Row = {}): Row => ({
  id: 'emp-1', guard_code: 'G-001', user_id: null, linked_user_ids: [], full_name: 'Juan Dela Cruz',
  employee_type: 'guard', status: 'on_duty', position: null, employment_type: null,
  first_name: null, middle_name: null, last_name: null, suffix: null, ...extra,
})
const profile = (id: string, roles: string[], status: string, extra: Row = {}): Row => ({
  id, roles, status, email: `${id}@example.invalid`, first_name: null, middle_name: null, last_name: null,
  suffix: null, contact_number: null, ...extra,
})

beforeEach(() => {
  mocks.db = {
    profiles: [profile('admin-1', ['admin'], 'active'), profile(ACCT, ['guard'], 'pending')],
    employees: [emp()],
    detachment_supervisors: [],
  }
  mocks.callerId = 'admin-1'
  mocks.realGate = false
  mocks.hasAdmin = true
  mocks.writes = []
  mocks.failReadOfProfile = null
  mocks.lostRead = null
  mocks.gate.mockReset().mockResolvedValue(gateResult())
  mocks.rpc.mockReset().mockResolvedValue({ data: { status: 'ok', granted_roles: ['guard'], email: null }, error: null })
  mocks.createAdminClient.mockClear()
  mocks.audit.mockClear()
  mocks.authUser = null
  mocks.authLookupThrows = false
  mocks.canEditHr = true
})

const lastRpc = () => mocks.rpc.mock.calls.at(-1) as [string, Record<string, unknown>]
const args = () => lastRpc()[1]

describe('permission gate (real authorizeUserEdit)', () => {
  async function gate() {
    mocks.realGate = true
    return vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')
  }

  it('a regular admin is refused for a privileged target', async () => {
    mocks.db.profiles.push(profile('boss', ['admin'], 'active'))
    const a = await gate()
    await expect(a.authorizeUserEdit('boss')).rejects.toThrow('only the Super Admin')
  })

  it('Super Admin passes and gets targetFound/targetRoles', async () => {
    mocks.db.profiles[0] = profile('admin-1', ['admin', 'super_admin'], 'active')
    mocks.db.profiles.push(profile('boss', ['admin'], 'active'))
    const a = await gate()
    await expect(a.authorizeUserEdit('boss')).resolves.toEqual({
      actorId: 'admin-1', actorIsSuperAdmin: true, targetFound: true, targetRoles: ['admin'], targetStatus: 'active',
    })
  })

  // Catches (R1-F1): a failed target read reported as "the account is gone" (targetFound=false), so Delete answered "changed" and
  // Link answered "Account no longer exists" while the account was fine.
  it('a failed target read throws a fixed message; it is not reported as a missing account', async () => {
    mocks.db.profiles.push(profile('boss', ['guard'], 'pending'))
    mocks.failReadOfProfile = 'boss'
    const a = await gate()
    await expect(a.authorizeUserEdit('boss')).rejects.toThrow('Could not verify the account. Try again.')
  })

  // Catches (R1-B3): the application guard compared the id as an exact string, so an upper-case, braced or hyphen-less spelling of the
  // System actor id passed it while Postgres reads all of them as the same uuid.
  it.each([
    '00000000-0000-0000-0000-0000000005a5',
    '00000000-0000-0000-0000-0000000005A5',
    '{00000000-0000-0000-0000-0000000005a5}',
    '0000000000000000000000000000' + '05a5',
  ])('the System actor is refused in every spelling: %s', async (id) => {
    const a = await gate()
    await expect(a.authorizeUserEdit(id)).rejects.toThrow('built-in automation account')
  })

  it('a missing target is returned, not thrown', async () => {
    const a = await gate()
    await expect(a.authorizeUserEdit('gone')).resolves.toMatchObject({
      actorId: 'admin-1', targetFound: false, targetRoles: null, targetStatus: null,
    })
  })

  it('requireUserEditPermission still throws "Target user not found" for a regular admin with a missing target', async () => {
    const a = await gate()
    await expect(a.requireUserEditPermission('gone')).rejects.toThrow('Target user not found')
  })
})

describe('linkEmployeeByGuardCode', () => {
  // K (#2482), admin path. Catches: a head-office employee linked with a blank position got Security Guard + the guard role.
  it('head-office employee, blank position: the patch has no position and no employee_type, and p_new_roles is only the preserved RBAC roles', async () => {
    mocks.db.employees = [emp({ employee_type: 'office' })]
    mocks.gate.mockResolvedValue(gateResult({ targetRoles: ['guard', 'department_manager'] }))
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    const a = args()
    expect(a.p_patch).toEqual({ employment_type: 'office_employee', add_email: `${ACCT}@example.invalid` })
    expect(a.p_new_roles).toEqual(['department_manager'])
    expect(Object.keys(a.p_patch as object)).not.toContain('position')
    expect(Object.keys(a.p_patch as object)).not.toContain('employee_type')
  })

  it('p_actor_id and the profile snapshot come from the gate result, not a later read', async () => {
    // The gate saw super_admin; the row the action could read later does not carry it.
    mocks.gate.mockResolvedValue(gateResult({ actorId: 'gate-actor', targetRoles: ['guard', 'super_admin'], targetStatus: 'pending' }))
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    const a = args()
    expect(a.p_actor_id).toBe('gate-actor')
    expect((a.p_expect as Row).profile_roles).toEqual(['guard', 'super_admin'])
    expect((a.p_expect as Row).profile_status).toBe('pending')
    expect(a.p_new_roles).toEqual(['guard', 'super_admin'])
  })

  it('sends the snapshot it read; p_slot is primary without a user_id, alias with one', async () => {
    mocks.db.employees = [emp({ position: 'Security Guard', linked_user_ids: ['other-acct'] })]
    await linkEmployeeByGuardCode(ACCT, 'G-001')
    expect(lastRpc()[0]).toBe('link_account_to_employee')
    expect(args()).toMatchObject({
      p_account_id: ACCT, p_employee_id: 'emp-1', p_slot: 'primary',
      p_expect: {
        employee_status: 'on_duty', employee_type: 'guard', position: 'Security Guard', user_id: null,
        linked_user_ids: ['other-acct'], holder_ids: [], guard_code: 'G-001',
      },
    })

    mocks.db.employees = [emp({ user_id: 'primary-acct' })]
    await linkEmployeeByGuardCode(ACCT, 'G-001')
    expect(args().p_slot).toBe('alias')
    expect((args().p_expect as Row).user_id).toBe('primary-acct')
  })

  // Catches: a holder the signed-in admin's own read cannot see being left out of holder_ids, so the database
  // step would skip its "someone else linked it meanwhile" check.
  it('holders are read with the admin client', async () => {
    mocks.db.employees = [
      emp(),
      emp({ id: 'emp-9', guard_code: 'G-009', user_id: ACCT, hidden_from_user: true }),
      emp({ id: 'emp-8', guard_code: 'G-008', linked_user_ids: [ACCT] }),
    ]
    await linkEmployeeByGuardCode(ACCT, 'G-001')
    expect([...((args().p_expect as Row).holder_ids as string[])].sort()).toEqual(['emp-8', 'emp-9'])
  })

  // Catches (R1-B8): a legacy NULL element in linked_user_ids went to the database as JSON null, which rejects the whole call, so such an
  // employee could never be linked again.
  it('a NULL element in the employee alias array is not sent in p_expect', async () => {
    mocks.db.employees = [emp({ linked_user_ids: [null, 'other-acct'] })]
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    expect((args().p_expect as Row).linked_user_ids).toEqual(['other-acct'])
  })

  // Catches (R1-B10): a failed profile read dropped add_email silently; the login moved and its address stayed on the old employee.
  it('a failed profile-details read stops before the rpc with the fixed text', async () => {
    mocks.failReadOfProfile = ACCT
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ error: "Couldn't read this account — try again." })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches: an admin linking someone on details that changed under them (a pending person can now correct their guard code / name).
  it('a profile re-submitted since the admin looked is refused with the reload text and never reaches the rpc', async () => {
    mocks.db.profiles = [profile('admin-1', ['admin'], 'active'), profile(ACCT, ['guard'], 'pending', { profile_form_submitted_at: '2026-11-02T00:00:00Z' })]
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001', undefined, undefined, '2026-11-01T00:00:00Z')).toEqual({
      error: 'This person just updated their details — reload the page and check them before linking.',
    })
    expect(mocks.rpc).not.toHaveBeenCalled()
    // a caller that passes no stamp counts as "never submitted": refused for someone who has
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toMatchObject({ error: expect.stringContaining('just updated their details') })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Catches (R2-S1): a re-save landing between the action's read and the locked step answering "close and confirm again", which the page's old stamp then refuses forever.
  it('a "changed" answer for the profile stamp tells the admin to reload', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'changed', detail: 'profile_form_submitted_at' }, error: null })
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({
      error: 'This person just updated their details — reload the page and check them before linking.',
    })
  })

  it('a matching stamp still links', async () => {
    mocks.db.profiles = [profile('admin-1', ['admin'], 'active'), profile(ACCT, ['guard'], 'pending', { profile_form_submitted_at: '2026-11-02T00:00:00Z' })]
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001', undefined, undefined, '2026-11-02T00:00:00Z')).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    expect(lastRpc()[0]).toBe('link_account_to_employee')
  })

  it('missing profile -> error, rpc not called', async () => {
    mocks.gate.mockResolvedValue(gateResult({ targetFound: false, targetRoles: null, targetStatus: null }))
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ error: 'Account no longer exists. Refresh the page.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a permission failure never reaches the database', async () => {
    mocks.gate.mockRejectedValue(new Error('Forbidden: only the Super Admin can edit admin accounts'))
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ error: 'Forbidden: only the Super Admin can edit admin accounts' })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(mocks.createAdminClient).not.toHaveBeenCalled()
  })

  it('already linked on the target short-circuits without the rpc; a terminal status is refused without the rpc', async () => {
    mocks.db.employees = [emp({ linked_user_ids: [ACCT] })]
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ ok: true, data: { outcome: 'already_linked', roles: ['guard'] } })
    mocks.db.employees = [emp({ status: 'backout' })]
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({
      error: 'Cannot link — Juan Dela Cruz is backout. Reinstate the employee before linking an account.',
    })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('service-role key missing: the existing error, no rpc', async () => {
    mocks.hasAdmin = false
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001')).toEqual({ error: 'Service-role key not configured on this environment.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  describe('result mapping', () => {
    const run = async (data: unknown, error: unknown = null) => {
      mocks.rpc.mockResolvedValue({ data, error })
      return linkEmployeeByGuardCode(ACCT, 'G-001')
    }

    it('changed -> text with "changed" and "confirm again"', async () => {
      const r = await run({ status: 'changed', detail: 'holders' })
      expect('error' in r && r.error).toMatch(/changed/i)
      expect('error' in r && r.error).toMatch(/confirm again/i)
      expect(mocks.audit).not.toHaveBeenCalled()
    })
    it('forbidden', async () => {
      expect(await run({ status: 'forbidden' })).toEqual({ error: 'You no longer have permission to link this account.' })
    })
    it('inactive uses the RETURNED employee_status', async () => {
      expect(await run({ status: 'inactive', employee_status: 'awol_permanent' })).toHaveProperty('error',
        'Cannot link — Juan Dela Cruz is awol permanent. Reinstate the employee before linking an account.')
    })
    it('not_found', async () => {
      expect(await run({ status: 'not_found', detail: 'employee' })).toEqual({ error: 'Employee no longer exists. Refresh the page.' })
      expect(await run({ status: 'not_found', detail: 'profile' })).toEqual({ error: 'Account no longer exists. Refresh the page.' })
    })
    it('email_conflict', async () => {
      expect(await run({ status: 'email_conflict' })).toEqual({
        error: "This login's email address is already on another employee record. Remove it there first, then link.",
      })
    })
    // #2598: the database refuses a login a stranger may hold the password of; the admin must be told what to do, not 'try again'
    it('refused / self_signup (confirmation mailed + password) -> the fixed explanation, no audit', async () => {
      mocks.authUser = { email: 'a@example.invalid', confirmation_sent_at: '2026-12-01T00:00:00Z', identities: [{ provider: 'email', identity_data: { email: 'a@example.invalid' } }] }
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({
        error: 'This login was created with an email and password outside the app, so someone else may know its password. Delete it, then have the employee sign in with Google or use a training invite.',
      })
      expect(mocks.audit).not.toHaveBeenCalled()
    })
    // #2929: the marker has three arms; a renamed Google login must not be told it was "created with an email and password"
    it('refused / self_signup for a Google login whose address no longer matches -> the Google text, not the password text', async () => {
      mocks.authUser = { email: 'new.name@example.invalid', identities: [{ provider: 'google', identity_data: { email: 'old.name@example.invalid' } }] }
      const r = await run({ status: 'refused', detail: 'self_signup' })
      expect(r).toEqual({ error: expect.stringContaining("Google address no longer matches") })
      expect(JSON.stringify(r)).not.toContain('email and password')
      expect(mocks.audit).not.toHaveBeenCalled()
    })
    it('refused / self_signup for a Google identity with no email at all -> the Google text', async () => {
      mocks.authUser = { email: 'a@example.invalid', identities: [{ provider: 'google', identity_data: {} }] }
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({ error: expect.stringContaining('Google address no longer matches') })
    })
    it('refused / self_signup for a login whose email was changed outside the app -> the changed-email text', async () => {
      mocks.authUser = { email: 'a@example.invalid', email_change_sent_at: '2026-12-01T00:00:00Z', identities: [{ provider: 'email', identity_data: { email: 'a@example.invalid' } }] }
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({ error: expect.stringContaining('email address was changed outside the app') })
    })
    // R1-B5: the documented combined state (login address changed, Google identity still on the old one) is the changed-email arm
    it('refused / self_signup for a Google login whose email was changed (identity still on the old address) -> the changed-email text', async () => {
      mocks.authUser = { email: 'new@example.invalid', email_change_sent_at: '2026-12-01T00:00:00Z', identities: [{ provider: 'google', identity_data: { email: 'old@example.invalid' } }] }
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({ error: expect.stringContaining('email address was changed outside the app') })
    })
    it('refused / self_signup with a matching Google identity and nothing else, or a failed / empty lookup -> the general sentence', async () => {
      const general = "This login can't be linked safely: someone other than the employee may hold it. Delete it, then have the employee sign in with Google or use a training invite."
      mocks.authUser = { email: 'a@example.invalid', identities: [{ provider: 'google', identity_data: { email: 'A@Example.invalid' } }] }
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({ error: general })
      mocks.authUser = null
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({ error: general })
      mocks.authLookupThrows = true
      expect(await run({ status: 'refused', detail: 'self_signup' })).toEqual({ error: general })
    })
    it('already_linked -> already linked with no audit', async () => {
      expect(await run({ status: 'already_linked' })).toEqual({ ok: true, data: { outcome: 'already_linked', roles: ['guard'] } })
      expect(mocks.audit).not.toHaveBeenCalled()
    })
    it('ok -> linked with the granted roles, plus one audit event carrying granted_roles from the result', async () => {
      expect(await run({ status: 'ok', granted_roles: ['guard', 'supervisor'] })).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard', 'supervisor'] } })
      expect(mocks.audit).toHaveBeenCalledTimes(1)
      expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
        resourceId: ACCT, metadata: { employee_id: 'emp-1', guard_code: 'G-001', granted_roles: ['guard', 'supervisor'] },
      }))
    })
    it('40P01 -> retry text; any other rpc error -> fixed text WITHOUT the exception message', async () => {
      expect(await run(null, { code: '40P01', message: 'deadlock detected' })).toEqual({ error: 'Another change was in progress. Try again.' })
      const r = await run(null, { code: 'P0001', message: 'link_update_failed secret detail' })
      expect(r).toEqual({ error: "Couldn't link the account. Try again, or refresh the page." })
    })
  })

  it('no per-table writes remain', async () => {
    await linkEmployeeByGuardCode(ACCT, 'G-001')
    expect(mocks.writes).toEqual([])
  })
})

describe('deleteUserAccount / bulkDeleteAccounts', () => {
  const answer = (data: unknown, error: unknown = null) => mocks.rpc.mockResolvedValue({ data, error })

  it('ok -> {} plus one audit event with the returned email; the rpc gets the gate snapshot', async () => {
    mocks.gate.mockResolvedValue(gateResult({ actorId: 'gate-actor', targetRoles: ['guard'], targetStatus: 'pending' }))
    answer({ status: 'ok', email: 'gone@example.invalid' })
    expect(await deleteUserAccount(ACCT)).toEqual({})
    expect(lastRpc()).toEqual(['delete_pending_account', {
      p_actor_id: 'gate-actor', p_user_id: ACCT, p_expect_roles: ['guard'], p_expect_status: 'pending', p_expect_form_submitted_at: null,
    }])
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ resourceId: ACCT, metadata: { email: 'gone@example.invalid' } }))
  })

  // Catches (R1-B2, R2-B1): a Delete erasing the answers a user submitted after the admin chose the account. Both actions send the stamp
  // the admin SAW, never a later read: single = none (offered only for an unsubmitted signup), bulk = each row's shown stamp.
  it('single delete expects no submitted form; bulk delete sends each row\'s shown stamp', async () => {
    mocks.gate.mockResolvedValue(gateResult())
    answer({ status: 'ok', email: null })
    await deleteUserAccount(ACCT)
    expect(args().p_expect_form_submitted_at).toBeNull()
    await bulkDeleteAccounts([{ id: ACCT, formSubmittedAt: null }])
    expect(args().p_expect_form_submitted_at).toBeNull()
    await bulkDeleteAccounts([{ id: ACCT, formSubmittedAt: '2026-11-20T08:00:00+00:00' }])
    expect(args().p_expect_form_submitted_at).toBe('2026-11-20T08:00:00+00:00')
  })

  it('bulk: a row whose stamp went stale answers changed and is reported failed, nothing audited', async () => {
    mocks.gate.mockResolvedValue(gateResult())
    answer({ status: 'changed' })
    const res = await bulkDeleteAccounts([{ id: ACCT, formSubmittedAt: null }])
    expect(res).toMatchObject({ ok: 0, failed: 1 })
    expect(res.errors[0]).toMatch(/changed.*try again/i)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Catches: Delete removing a login that is linked to an employee or active; the text must point at the visible button.
  it.each(['refused_linked', 'refused_active'])('%s -> the refusal text naming "Delete — force re-submit"', async (status) => {
    answer({ status })
    expect(await deleteUserAccount(ACCT)).toEqual({
      error: 'This account is linked to an employee or is not a pending signup, so it cannot be deleted. Use "Delete — force re-submit" to reset its profile setup instead.',
    })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('changed / forbidden -> fixed retry / permission text', async () => {
    answer({ status: 'changed' })
    expect((await deleteUserAccount(ACCT)).error).toMatch(/changed.*try again/i)
    answer({ status: 'forbidden' })
    expect((await deleteUserAccount(ACCT)).error).toBe('You no longer have permission to delete this account.')
  })

  it('not_found -> {} and NO audit (a retry of a real deletion is success)', async () => {
    answer({ status: 'not_found' })
    expect(await deleteUserAccount(ACCT)).toEqual({})
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Catches (Review Focus 5): an auth login whose profile row is missing being reported as deleted.
  it('inconsistent -> an error, never success', async () => {
    answer({ status: 'inconsistent' })
    expect(await deleteUserAccount(ACCT)).toEqual({ error: 'This login has no profile record, so it was not deleted.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('blocked -> the "database blocked the delete" text', async () => {
    answer({ status: 'blocked' })
    expect((await deleteUserAccount(ACCT)).error).toMatch(/database blocked the delete/)
  })

  it('40P01 -> retry; any other rpc error -> fixed text without the message', async () => {
    answer(null, { code: '40P01', message: 'deadlock detected' })
    expect(await deleteUserAccount(ACCT)).toEqual({ error: 'Another change was in progress. Try again.' })
    answer(null, { code: 'P0001', message: 'check_violation: super_admin floor secret' })
    const r = await deleteUserAccount(ACCT)
    expect(r.error).toBe("Couldn't delete the account. Try again, or refresh the page.")
    expect(r.error).not.toMatch(/secret|floor/)
  })

  it('service-role key missing -> the existing error, no rpc; gate rejects -> no rpc', async () => {
    mocks.hasAdmin = false
    expect(await deleteUserAccount(ACCT)).toEqual({ error: 'Service-role key not configured on this environment.' })
    mocks.hasAdmin = true
    mocks.gate.mockRejectedValue(new Error('Forbidden: only the Super Admin can edit admin accounts'))
    expect((await deleteUserAccount(ACCT)).error).toMatch(/Forbidden/)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('no per-table writes remain (no employees update, no auth.admin.deleteUser)', async () => {
    answer({ status: 'ok', email: null })
    await deleteUserAccount(ACCT)
    expect(mocks.writes).toEqual([])
  })

  // Real gate, target profile already gone: a regular admin's retry reaches the rpc and gets not_found -> {} instead
  // of "Target user not found" (which would turn a genuine deletion's retry into an error).
  it('REAL permission path: a regular admin deleting an already-deleted account reaches the rpc and gets {}', async () => {
    mocks.realGate = true
    answer({ status: 'not_found' })
    expect(await deleteUserAccount('gone')).toEqual({})
    expect(lastRpc()[1]).toMatchObject({ p_actor_id: 'admin-1', p_user_id: 'gone', p_expect_roles: null, p_expect_status: null })
  })

  describe('bulk', () => {
    const sequence = (...answers: Array<Record<string, unknown>>) => {
      mocks.rpc.mockReset()
      for (const a of answers) mocks.rpc.mockResolvedValueOnce({ data: a, error: null })
    }
    const REFUSAL = 'This account is linked to an employee or is not a pending signup, so it cannot be deleted. Use "Delete — force re-submit" to reset its profile setup instead.'

    it('[pending, linked, pending] -> ok 2, failed 1, the refusal text', async () => {
      sequence({ status: 'ok', email: null }, { status: 'refused_linked' }, { status: 'ok', email: null })
      expect(await bulkDeleteAccounts(rowsOf('a', 'b', 'c'))).toEqual({ ok: 2, skipped: 0, failed: 1, errors: [REFUSAL] })
    })
    it('[deleted-already, pending] -> ok 2', async () => {
      sequence({ status: 'not_found' }, { status: 'ok', email: null })
      expect(await bulkDeleteAccounts(rowsOf('a', 'b'))).toMatchObject({ ok: 2, failed: 0 })
    })
    it('[inconsistent, pending] -> ok 1, failed 1', async () => {
      sequence({ status: 'inconsistent' }, { status: 'ok', email: null })
      expect(await bulkDeleteAccounts(rowsOf('a', 'b'))).toMatchObject({ ok: 1, failed: 1, errors: ['This login has no profile record, so it was not deleted.'] })
    })
  })
})

// #2500: Reset ("Delete — force re-submit") used separate writes (clear user_id, each alias row, then the profile), so a concurrent link
// could leave the account linked but pending, or unlinked but active. It is now ONE locked step, reset_profile_setup.
describe('resetProfileSetup', () => {
  const answer = (data: unknown, error: unknown = null) => mocks.rpc.mockResolvedValue({ data, error })

  // Catches: a Reset that writes employees / profiles itself (the race), or sends roles read later than the gate.
  it('ok -> {} plus one audit event; ONE rpc with the gate snapshot and the preserved RBAC roles plus guard; no per-table writes', async () => {
    mocks.gate.mockResolvedValue(gateResult({ actorId: 'gate-actor', targetRoles: ['supervisor', 'guard', 'department_manager'], targetStatus: 'active' }))
    answer({ status: 'ok', unlinked: ['emp-1'] })
    expect(await resetProfileSetup(ACCT)).toEqual({})
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    const [fn, a] = lastRpc()
    expect(fn).toBe('reset_profile_setup')
    expect(a).toMatchObject({ p_actor_id: 'gate-actor', p_user_id: ACCT, p_expect_roles: ['supervisor', 'guard', 'department_manager'], p_expect_status: 'active' })
    expect([...(a.p_new_roles as string[])].sort()).toEqual(['department_manager', 'guard'])
    expect(mocks.writes).toEqual([])
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  it('changed / forbidden / not_found -> fixed text, no audit', async () => {
    answer({ status: 'changed' })
    expect((await resetProfileSetup(ACCT)).error).toMatch(/changed.*try again/i)
    answer({ status: 'forbidden' })
    expect((await resetProfileSetup(ACCT)).error).toBe('You no longer have permission to reset this account.')
    answer({ status: 'not_found' })
    expect((await resetProfileSetup(ACCT)).error).toBe('This account no longer exists. Refresh the page.')
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('40P01 -> retry; any other rpc error -> fixed text without the message', async () => {
    answer(null, { code: '40P01', message: 'deadlock detected' })
    expect(await resetProfileSetup(ACCT)).toEqual({ error: 'Another change was in progress. Try again.' })
    answer(null, { code: '22023', message: 'reset_roles_invalid secret' })
    const r = await resetProfileSetup(ACCT)
    expect(r.error).toBe("Couldn't reset the account. Try again, or refresh the page.")
    expect(r.error).not.toMatch(/secret/)
  })

  it('a missing target, a gate rejection or a missing service-role key never reaches the rpc', async () => {
    mocks.gate.mockResolvedValue(gateResult({ targetFound: false, targetRoles: null, targetStatus: null }))
    expect(await resetProfileSetup(ACCT)).toEqual({ error: 'This account no longer exists. Refresh the page.' })
    mocks.gate.mockRejectedValue(new Error('Forbidden: only the Super Admin can edit admin accounts'))
    expect((await resetProfileSetup(ACCT)).error).toMatch(/Forbidden/)
    mocks.gate.mockResolvedValue(gateResult())
    mocks.hasAdmin = false
    expect(await resetProfileSetup(ACCT)).toEqual({ error: 'Service-role key not configured on this environment.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('turnLoginBackOn', () => {
  const seen = { employeeStatus: 'on_duty', employeeType: 'guard', roles: ['guard', 'supervisor'] as UserRole[] }

  // Catches: a demoted supervisor's login coming back with supervisor access because the old roles were sent on.
  it('sends the roles of the current employee type, keeping admin roles, with the snapshot the admin saw', async () => {
    mocks.gate.mockResolvedValue(gateResult({ targetRoles: ['guard', 'supervisor', 'discipline_officer'], targetStatus: 'inactive' }))
    mocks.rpc.mockResolvedValue({ data: { status: 'ok' }, error: null })
    expect(await turnLoginBackOn(ACCT, 'emp-1', seen)).toEqual({ ok: true, data: { roles: ['guard', 'discipline_officer'] } })
    expect(lastRpc()[0]).toBe('turn_login_back_on')
    expect(args()).toMatchObject({
      p_actor_id: 'admin-1', p_account_id: ACCT, p_employee_id: 'emp-1', p_new_roles: ['guard', 'discipline_officer'],
      p_expect: { employee_status: 'on_duty', employee_type: 'guard', profile_roles: ['guard', 'supervisor'] },
    })
  })

  // Catches: the raw PostgREST "could not find the function" text reaching the screen between the deploy and the owner's apply.
  it('a database without the function yet gets a fixed "not available" sentence', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } })
    expect(await turnLoginBackOn(ACCT, 'emp-1', seen)).toEqual({ error: 'Turning a login back on is not available yet. Try again later.' })
  })

  // Catches: the departed-holder refusal shown as "could not be verified, try again", which no retry ever gets past.
  it('a login also on a departed record tells the admin to unlink it there first', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'refused', detail: 'departed_holder' }, error: null })
    expect(await turnLoginBackOn(ACCT, 'emp-1', seen)).toEqual({
      error: 'This login is also on the record of someone who has left, so it stays off. Unlink it from that record first, then try again.',
    })
  })
})

// Replace the old login while linking (#603). The employee has one working login (old-acct); ACCT is linked and old-acct may be turned off.
describe('linking and turning the old login off', () => {
  const OLD = 'old-acct'
  const CONFIRM_AGAIN = { error: 'What this link does changed — close and confirm again.' }
  type Reply = { data?: unknown; error?: { code?: string; message?: string } | null; status?: number }
  let replies: { link: Reply; marker: Reply; replace: Reply[] }

  beforeEach(() => {
    mocks.db.profiles.push(profile(OLD, ['guard'], 'active', { last_seen_at: new Date().toISOString() }))
    mocks.db.employees = [emp({ user_id: OLD, links_version: 7 })]
    replies = {
      link: { data: { status: 'ok', granted_roles: ['guard'] }, error: null },
      marker: { data: false, error: null },
      replace: [{ data: { status: 'ok', detail: null }, error: null }],
    }
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'link_account_to_employee') return replies.link
      if (name === 'auth_login_is_self_signup_by_id') return replies.marker
      return replies.replace.length > 1 ? replies.replace.shift() : replies.replace[0]
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  const called = (name: string) => mocks.rpc.mock.calls.filter((c) => c[0] === name)
  const preview = async (queueMode = false) => {
    const res = await previewLinkByGuardCode(ACCT, 'G-001', undefined, false, queueMode)
    if ('error' in res) throw new Error(res.error)
    return res.data
  }
  // What the dialog sends for the preview it showed; `tick` = the account id beside the ticked box.
  const confirmation = async (tick: string | null = OLD) => {
    const { outcome, linksVersion } = await preview()
    if (outcome.kind !== 'link') throw new Error(outcome.kind)
    mocks.rpc.mockClear()
    return {
      slot: outcome.slot, newRoles: outcome.newRoles, removedRoles: outcome.removedRoles, movedFromIds: outcome.movedFrom.map((m) => m.id),
      linksVersion, sets: outcome.linkDefaults, ...(tick ? { replaceLogin: { accountId: tick } } : {}),
    }
  }
  const link = (expected: Awaited<ReturnType<typeof confirmation>>) => linkEmployeeByGuardCode(ACCT, 'G-001', 'emp-1', expected)

  // Failure caught: a link turning a working login off although the admin never ticked the box.
  it('nothing ticked: the old login is never touched and the answer is the plain one', async () => {
    expect(await preview()).toMatchObject({ replaceLogin: { accountId: OLD, usedRecently: true }, replaceOffReason: null })
    const expected = await confirmation(null)
    expect(await link(expected)).toStrictEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual(['link_account_to_employee'])
  })

  // Failure caught: the wrong login turned off, the post-link version or browser roles sent (the database then always answers "changed"),
  // or a second audit row beside the database's own.
  it('ticked: one call after the link, with the previewed version and the roles the server read and granted', async () => {
    const expected = await confirmation()
    expect(await link(expected)).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'], oldLogin: { state: 'off' } } })
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual(['auth_login_is_self_signup_by_id', 'link_account_to_employee', 'replace_employee_login'])
    expect(called('replace_employee_login')[0][1]).toEqual({
      p_actor_id: 'admin-1', p_old: OLD, p_new: ACCT, p_employee_id: 'emp-1',
      p_expect: { employee_type: 'guard', links_version: 7, old_roles: ['guard'], new_roles: ['guard'] },
    })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  // Failure caught: a login turned off although this click linked nothing.
  it('is not called after already_linked or a refused link', async () => {
    const expected = await confirmation()
    // 'unknown', not 'not_off': a retry after a lost answer may find the old login already off, and nothing here reads it.
    const untouched = { ok: true, data: { outcome: 'already_linked', roles: ['guard'], oldLogin: { state: 'unknown' } } }
    replies.link = { data: { status: 'already_linked' }, error: null }
    expect(await link(expected)).toEqual(untouched)
    replies.link = { data: { status: 'changed', detail: 'holders' }, error: null }
    expect(await link(expected)).toHaveProperty('error')
    replies.link = { data: null, error: { code: '08006' } }
    expect(await link(expected)).toHaveProperty('error')
    mocks.db.employees = [emp({ user_id: OLD, linked_user_ids: [ACCT], links_version: 8 })]
    expect(await link(expected)).toEqual(untouched)
    expect(called('replace_employee_login')).toEqual([])
  })

  // Failure caught, per row: a login turned off that must stay on, either offered in the pop-up or turned off after it stopped qualifying.
  const ANOTHER = () => {
    mocks.db.profiles.push(profile('second', ['guard'], 'active'))
    mocks.db.employees = [emp({ user_id: OLD, linked_user_ids: [null, 'second'], links_version: 7 })]
  }
  const oldIs = (extra: Row) => () => { mocks.db.profiles = mocks.db.profiles.map((p) => (p.id === OLD ? { ...p, ...extra } : p)) }
  const UNPROVEN = "The app can't confirm who holds the old login, so it can't be turned off here."
  const UNREADABLE = 'The old login could not be checked. Close and open this again.'
  it.each<[string, () => void, string]>([
    ['no Human Resources edit', () => { mocks.canEditHr = false }, 'Turning off the old login needs Human Resources edit access.'],
    ['no employee type', () => { mocks.db.employees = [emp({ user_id: OLD, links_version: 7, employee_type: '' })] }, "The old login can't be turned off here: this employee has no employee type."],
    ['two other logins on', ANOTHER, 'More than one of their logins is on. Use Multiple logins to sort them out.'],
    ['an admin-tier old login', oldIs({ roles: ['guard', 'department_manager'] }), "The old login is an admin account, so it can't be turned off here."],
    ['the acting admin\'s own login', () => { mocks.gate.mockResolvedValue(gateResult({ actorId: OLD })) }, "The old login is your own, so it can't be turned off here."],
    ['different roles', oldIs({ roles: ['guard', 'sa'] }), "The old login has different roles from the new one, so it can't be turned off here."],
    ['another employee holding it', () => { mocks.db.employees.push(emp({ id: 'emp-9', guard_code: 'G-009', linked_user_ids: [OLD], hidden_from_user: true })) }, "The old login is also on another employee's record, so it can't be turned off here."],
    ['a self sign-up login', () => { replies.marker = { data: true, error: null } }, UNPROVEN],
    ['an unknown self sign-up answer', () => { replies.marker = { data: null, error: null } }, UNPROVEN],
    ['a failed self sign-up check', () => { replies.marker = { data: null, error: { code: '57014' } } }, UNREADABLE],
    ['a lost primary holder read', () => { mocks.lostRead = `user_id=${OLD}` }, UNREADABLE],
    ['a lost alias holder read', () => { mocks.lostRead = `linked_user_ids=${OLD}` }, UNREADABLE],
  ])('no offer, and a ticked confirm writes nothing: %s', async (_label, change, reason) => {
    const expected = await confirmation()
    change()
    const shown = await preview()
    expect(shown).toMatchObject({ replaceLogin: null, replaceOffReason: reason })
    mocks.rpc.mockClear()
    expect(await link(expected)).toEqual(CONFIRM_AGAIN)
    expect(called('link_account_to_employee')).toEqual([])
    expect(called('replace_employee_login')).toEqual([])
  })

  // Failure caught: a "why not" line (or a wasted Auth lookup) for an employee with no working login to turn off.
  it('says nothing when no other login is on', async () => {
    oldIs({ status: 'inactive' })()
    expect(await preview()).toMatchObject({ replaceLogin: null, replaceOffReason: null })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Failure caught: a tick left over from another login, or a hand-built queue request, turning a login off.
  it('refuses a tick naming another account, and any tick in the queue', async () => {
    const expected = await confirmation('second')
    expect(await link(expected)).toEqual(CONFIRM_AGAIN)
    mocks.db.profiles[1] = profile(ACCT, ['guard'], 'pending', { profile_form_submitted_at: '2026-11-02T00:00:00Z', guard_code_input: 'G-001' })
    const ticked = await confirmation()
    expect(await preview(true)).toMatchObject({ replaceLogin: null, replaceOffReason: null })
    mocks.rpc.mockClear()
    expect(await linkEmployeeByGuardCode(ACCT, 'G-001', 'emp-1', ticked, '2026-11-02T00:00:00Z', false, true)).toEqual(CONFIRM_AGAIN)
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // Failure caught: a link that landed reported as failed, a deadlock not retried, or a write that may have committed sent a second time.
  const deadlock = { data: null, error: { code: '40P01' }, status: 500 }
  const ok = { data: { status: 'ok' }, error: null, status: 200 }
  it.each<[string, Reply[], number, unknown]>([
    ['a deadlock, then ok', [deadlock, ok], 2, { state: 'off' }],
    ['two deadlocks', [deadlock, deadlock], 2, { state: 'not_off', reason: 'another change was in progress' }],
    ['a database error', [{ data: null, error: { code: '23505', message: 'secret detail' }, status: 409 }], 1, { state: 'not_off', reason: 'something went wrong while turning it off' }],
    ['a refusal', [{ data: { status: 'refused', detail: 'self_signup' }, error: null }], 1, { state: 'not_off', reason: "the app can't confirm who holds it" }],
    ['a changed answer', [{ data: { status: 'changed', detail: 'links_version' }, error: null }], 1, { state: 'not_off', reason: 'the account or employee changed while you were linking' }],
    ['no code', [{ data: null, error: { code: '', message: 'fetch failed' }, status: 0 }], 1, { state: 'unknown' }],
    ['a lost connection', [{ data: null, error: { code: '08006' }, status: 500 }], 1, { state: 'unknown' }],
    ['PostgREST without the database', [{ data: null, error: { code: 'PGRST002' }, status: 503 }], 1, { state: 'unknown' }],
    ['an empty answer', [{ data: null, error: null }], 1, { state: 'unknown' }],
  ])('after the link: %s', async (_label, replace, calls, oldLogin) => {
    const expected = await confirmation()
    replies.replace = [...replace]
    expect(await link(expected)).toEqual({ ok: true, data: { outcome: 'linked', roles: ['guard'], oldLogin } })
    expect(called('replace_employee_login')).toHaveLength(calls)
  })

  it('after the link: a thrown call is unknown, not an error, and not retried', async () => {
    const expected = await confirmation()
    mocks.rpc.mockImplementation(async (name: string) => {
      if (name === 'replace_employee_login') throw new Error('socket hang up')
      return name === 'link_account_to_employee' ? replies.link : replies.marker
    })
    expect(await link(expected)).toMatchObject({ ok: true, data: { oldLogin: { state: 'unknown' } } })
    expect(called('replace_employee_login')).toHaveLength(1)
  })
})
