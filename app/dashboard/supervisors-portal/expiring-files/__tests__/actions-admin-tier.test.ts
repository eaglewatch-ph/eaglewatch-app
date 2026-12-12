import { describe, it, expect, vi, beforeEach } from 'vitest'

// requireRenewalCaller: the admin tier (admin / super_admin / department_manager)
// is unscoped (allowed-detachments null, authorize admits any guard); a
// supervisor is scoped to their detachments; anyone else is refused. The
// profiles below omit the injected 'admin' role, so reverting the gate to
// roles.includes('admin') makes the DM-only / Super-only cases go red.

let roles: string[] = []
// The profiles read's error (null = it worked): PGRST116 is PostgREST's no-row answer for .single().
let profileError: { code?: string; message: string } | null = null
const getAccessibleDetachmentScope = vi.fn()
const performRenewalSubmit = vi.fn()
const performRenewalWithdraw = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1', email: 'sup@example.test' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => (profileError ? { data: null, error: profileError } : { data: { roles, status: 'active' }, error: null }) }) }) }),
  }),
}))
// the guard the address loader looks up sits in det-other (outside a supervisor's det-mine)
vi.mock('server-only', () => ({}))
const addressReads = vi.fn()
const logAuditEvent = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (...a: unknown[]) => logAuditEvent(...a) }))
// what the supervisor's in-scope address statement returns (the default rpc row is a guard outside the scope)
let rpcRow: Record<string, unknown> | null = null
vi.mock('@/lib/supabase/admin', () => ({
  // ONE row read carries the gate fields and the address (the loader authorizes that very row)
  createAdminClient: () => ({
    // the supervisor's scope and the guard's address come from ONE rpc statement; this guard is outside the supervisor's detachments (no address returned)
    rpc: async () => ({ data: [rpcRow ?? { id: '11111111-1111-4111-8111-111111111111', full_name: 'G', detachment_id: 'det-other', status: 'on_duty', in_scope: false, street: null, barangay: null, city: null, province: null }], error: null }),
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { addressReads(); return { data: { id: '11111111-1111-4111-8111-111111111111', detachment_id: 'det-other', status: 'on_duty', street: '1 Sample St', barangay: null, city: 'Sample City', province: null }, error: null } } }) }) }) }),
}))
vi.mock('@/lib/option-lists/load', () => ({ loadCityOptionsForSession: async () => [] }))
vi.mock('@/lib/dtr-scope', () => ({
  getAccessibleDetachmentScope: (...a: unknown[]) => getAccessibleDetachmentScope(...a),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: async () => {} }))
vi.mock('@/lib/doc201/renewal-submit', () => ({
  performRenewalSubmit: (...a: unknown[]) => performRenewalSubmit(...a),
  performRenewalWithdraw: (...a: unknown[]) => performRenewalWithdraw(...a),
}))
vi.mock('@/lib/doc201/renewal-notify', () => ({ notifyGuardRenewalDecided: async () => {} }))

import { submitDoc201Renewal, withdrawDoc201Renewal, loadRenewalAddress } from '../actions'

type Authorize = (emp: { detachment_id: string | null }) => Promise<{ ok: true } | { error: string }>
type WithdrawAuthorize = (sub: {
  submitted_by: string
  detachment_id: string | null
  employees: { user_id: string | null; linked_user_ids: string[] | null } | null
}) => { ok: true } | { error: string }

const input = { employeeId: 'e-1', docKey: 'nbi_clearance', proposedExpiry: '2027-01-01' } as never

beforeEach(() => {
  addressReads.mockClear()
  logAuditEvent.mockClear()
  rpcRow = null
  roles = []
  profileError = null
  getAccessibleDetachmentScope.mockReset()
  getAccessibleDetachmentScope.mockImplementation(async (_s: unknown, _u: string, isAdmin: boolean) => ({ ids: isAdmin ? null : ['det-mine'], readFailed: false }))
  performRenewalSubmit.mockReset()
  performRenewalSubmit.mockImplementation(async () => ({ error: 'stop-after-authorize-captured' }))
  performRenewalWithdraw.mockReset()
  performRenewalWithdraw.mockImplementation(async () => ({ error: 'stop-after-authorize-captured' }))
})

describe('submitDoc201Renewal — caller gate and scope', () => {
  it.each([[['department_manager']], [['super_admin']], [['admin']]])('%j is admitted unscoped', async (r) => {
    roles = r
    await submitDoc201Renewal(input)
    expect(getAccessibleDetachmentScope).toHaveBeenCalledWith(expect.anything(), 'user-1', true)
    expect(performRenewalSubmit).toHaveBeenCalledTimes(1)
    const authorize = performRenewalSubmit.mock.calls[0][2].authorize as Authorize
    expect(await authorize({ detachment_id: 'det-elsewhere' })).toEqual({ ok: true })
    expect(await authorize({ detachment_id: null })).toEqual({ ok: true })
    expect(performRenewalSubmit.mock.calls[0][2].supervisorUserId).toBeUndefined()
  })

  it('a supervisor is scoped by the database in the statement that reads the guard: the core gets their user id, not a request-start list', async () => {
    roles = ['supervisor']
    await submitDoc201Renewal(input)
    expect(performRenewalSubmit.mock.calls[0][2].supervisorUserId).toBe('user-1')
  })

  it.each([[['sa']], [['guard']], [[]]])('%j is refused before any write', async (r) => {
    roles = r
    expect(await submitDoc201Renewal(input)).toEqual({ error: 'Not authorised' })
    expect(performRenewalSubmit).not.toHaveBeenCalled()
  })
})

describe('withdrawDoc201Renewal — caller gate and scope', () => {
  const foreignSub = { submitted_by: 'someone-else', detachment_id: 'det-elsewhere', employees: null }

  it.each([[['department_manager']], [['super_admin']]])('%j withdraws a submission outside any detachment scope', async (r) => {
    roles = r
    await withdrawDoc201Renewal('sub-1', 'wrong scan')
    const authorize = performRenewalWithdraw.mock.calls[0][2] as WithdrawAuthorize
    expect(authorize(foreignSub)).toEqual({ ok: true })
  })

  it('a supervisor cannot withdraw a submission outside their scope', async () => {
    roles = ['supervisor']
    await withdrawDoc201Renewal('sub-1', 'wrong scan')
    const authorize = performRenewalWithdraw.mock.calls[0][2] as WithdrawAuthorize
    expect(authorize(foreignSub)).toEqual({ error: 'Not authorised.' })
  })

  it('an SA is refused before any write', async () => {
    roles = ['sa']
    expect(await withdrawDoc201Renewal('sub-1')).toEqual({ error: 'Not authorised' })
    expect(performRenewalWithdraw).not.toHaveBeenCalled()
  })
})

// #2888. Failure caught: a supervisor whose detachment-scope read failed (ids [] because nothing was read) was told the guard is "not in
// your detachment scope" / "Not authorised" (a permanent refusal) instead of a retryable "could not verify". The out-of-scope denials
// above (successful read) stay as they are.
describe('failed scope read: retry, not a permanent refusal', () => {
  const retry = { error: 'Could not verify your access right now. Please try again.' }
  beforeEach(() => {
    roles = ['supervisor']
    getAccessibleDetachmentScope.mockImplementation(async () => ({ ids: [], readFailed: true }))
  })

  it("withdraw: another submitter's row gets the retry; the caller's own submission still goes through", async () => {
    await withdrawDoc201Renewal('sub-1', 'wrong scan')
    const authorize = performRenewalWithdraw.mock.calls[0][2] as WithdrawAuthorize
    expect(authorize({ submitted_by: 'someone-else', detachment_id: 'det-mine', employees: null })).toEqual(retry)
    expect(authorize({ submitted_by: 'someone-else', detachment_id: null, employees: null })).toEqual({ error: 'Not authorised.' })
    expect(authorize({ submitted_by: 'user-1', detachment_id: 'det-mine', employees: null })).toEqual({ ok: true })
  })
})

// #2937. Failure caught: a failed profiles read (roles [] because nothing was read) was answered 'Not authorised', a permanent refusal, to
// a real supervisor or admin; it is "could not verify" (retry). A genuine no-row profile (PGRST116) stays a refusal.
describe('failed profile read: retry, not a permanent refusal', () => {
  const retry = { error: 'Could not verify your access right now. Please try again.' }
  it('submit, withdraw and the address load answer the retry and touch nothing', async () => {
    roles = ['supervisor']
    profileError = { code: '08006', message: 'db down' }
    expect(await submitDoc201Renewal(input)).toEqual(retry)
    expect(await withdrawDoc201Renewal('sub-1', 'wrong scan')).toEqual(retry)
    expect(await loadRenewalAddress('11111111-1111-4111-8111-111111111111', 'nbi_clearance')).toEqual(retry)
    expect(performRenewalSubmit).not.toHaveBeenCalled()
    expect(performRenewalWithdraw).not.toHaveBeenCalled()
    expect(addressReads).not.toHaveBeenCalled()
  })

  it('a missing profile row (PGRST116) is still a refusal', async () => {
    profileError = { code: 'PGRST116', message: 'no rows' }
    expect(await submitDoc201Renewal(input)).toEqual({ error: 'Not authorised' })
  })
})

describe('loadRenewalAddress — same gate and detachment scope as submitDoc201Renewal', () => {
  const GUARD = '11111111-1111-4111-8111-111111111111'

  it('DENY: a supervisor whose detachments do not include the guard\'s gets an error and no address', async () => {
    roles = ['supervisor']
    const res = await loadRenewalAddress(GUARD, 'nbi_clearance')
    expect(res).toEqual({ error: 'This guard is not in your detachment scope.' })
    expect(JSON.stringify(res)).not.toMatch(/Sample/)
  })

  it('DENY: a caller who is neither supervisor nor admin is refused before anything is read', async () => {
    roles = ['guard']
    expect(await loadRenewalAddress(GUARD, 'nbi_clearance')).toEqual({ error: 'Not authorised' })
    expect(addressReads).not.toHaveBeenCalled()
  })

  it('ALLOW: an admin-tier caller gets the address; a non-address key returns null without reading', async () => {
    roles = ['super_admin']
    expect(await loadRenewalAddress(GUARD, 'police_clearance')).toMatchObject({ ok: true, data: { address: { street: '1 Sample St' } } })
    addressReads.mockClear()
    expect(await loadRenewalAddress(GUARD, 'medical_cert')).toEqual({ ok: true, data: null })
    expect(addressReads).not.toHaveBeenCalled()
  })
})

// #2899. Failure caught: a supervisor could read any in-scope guard's full home address with nothing recording who looked. One event per
// supervisor read that returned an address; ids and the doc key only, never address text; no event for an admin, a refusal or no address.
describe('loadRenewalAddress — audit trail of a supervisor\'s address read', () => {
  const GUARD = '11111111-1111-4111-8111-111111111111'
  const inScope = { id: GUARD, full_name: 'G', detachment_id: 'det-mine', status: 'on_duty', in_scope: true, street: '1 Sample St', barangay: 'Sample Brgy', city: 'Sample City', province: 'Sample Prov' }

  it('a supervisor read that returns an address writes exactly one event with ids and the doc key only', async () => {
    roles = ['supervisor']
    rpcRow = inScope
    const res = await loadRenewalAddress(GUARD, 'nbi_clearance')
    expect(res).toMatchObject({ ok: true, data: { address: { street: '1 Sample St' } } })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    const event = logAuditEvent.mock.calls[0][0] as { action: string; resourceId: string; metadata: unknown }
    expect(event).toMatchObject({ action: 'doc201_renewal.address_viewed', resourceId: GUARD, metadata: { employeeId: GUARD, docKey: 'nbi_clearance' } })
    expect(Object.keys(event.metadata as object).sort()).toEqual(['docKey', 'employeeId'])
    expect(JSON.stringify(event)).not.toMatch(/Sample/)
    // The verified caller is passed in, so a failed second getUser() cannot leave an anonymous entry.
    expect(event).toMatchObject({ actor: { id: 'user-1', email: 'sup@example.test', role: 'supervisor' } })
  })

  it('an admin read writes no event', async () => {
    roles = ['super_admin']
    expect(await loadRenewalAddress(GUARD, 'nbi_clearance')).toMatchObject({ ok: true, data: { address: { street: '1 Sample St' } } })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('a supervisor read with no address on file, an out-of-scope guard or a non-address key writes no event', async () => {
    roles = ['supervisor']
    rpcRow = { ...inScope, street: null, barangay: null, city: null, province: null }
    expect(await loadRenewalAddress(GUARD, 'nbi_clearance')).toMatchObject({ ok: true, data: { address: null } })
    rpcRow = null
    expect(await loadRenewalAddress(GUARD, 'nbi_clearance')).toHaveProperty('error')
    expect(await loadRenewalAddress(GUARD, 'medical_cert')).toEqual({ ok: true, data: null })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

// A snapshot mismatch answers submitDoc201Renewal with the address on file (freshAddress): the same read, so the same one entry for a
// supervisor and none for an admin. Failure caught: a supervisor reading an in-scope guard's address through the submit with no trail.
describe('submitDoc201Renewal — audit trail of the address returned on a snapshot mismatch', () => {
  const mismatch = { error: 'changed', code: 'address_changed', freshAddress: { address: { street: '1 Sample St', barangay: null, city: 'Sample City', province: null }, snapshot: 's' } }
  const GUARD = '11111111-1111-4111-8111-111111111111'

  it('a supervisor gets exactly one event; an admin none; a mismatch with no address on file none', async () => {
    performRenewalSubmit.mockImplementation(async () => mismatch)
    roles = ['supervisor']
    expect(await submitDoc201Renewal({ employeeId: GUARD, docKey: 'nbi_clearance', proposedExpiry: '2027-01-01' } as never)).toEqual(mismatch)
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent.mock.calls[0][0]).toMatchObject({
      action: 'doc201_renewal.address_viewed', resourceId: GUARD, metadata: { employeeId: GUARD, docKey: 'nbi_clearance' },
      actor: { id: 'user-1', role: 'supervisor' },
    })
    logAuditEvent.mockClear()
    performRenewalSubmit.mockImplementation(async () => ({ ...mismatch, freshAddress: { address: null, snapshot: 's' } }))
    await submitDoc201Renewal({ employeeId: GUARD, docKey: 'nbi_clearance', proposedExpiry: '2027-01-01' } as never)
    performRenewalSubmit.mockImplementation(async () => mismatch)
    roles = ['super_admin']
    await submitDoc201Renewal({ employeeId: GUARD, docKey: 'nbi_clearance', proposedExpiry: '2027-01-01' } as never)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
