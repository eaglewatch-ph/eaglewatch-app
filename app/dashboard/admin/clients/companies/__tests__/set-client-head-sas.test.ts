import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireAdmin = vi.fn()
const getAuthUser = vi.fn()
const requireSectionEdit = vi.fn()
const sessionRpc = vi.fn()
const adminRpc = vi.fn()
const createAdminClient = vi.fn()
const logAuditEvent = vi.fn()
const revalidatePath = vi.fn()
const accountState = vi.fn()
const loadClientHeadSas = vi.fn()

vi.mock('@/lib/auth', () => ({
  requireAdmin: (...a: unknown[]) => requireAdmin(...a),
  getAuthUser: (...a: unknown[]) => getAuthUser(...a),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a),
  requireSectionView: vi.fn(),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: (...a: unknown[]) => sessionRpc(...a) }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: (...a: unknown[]) => createAdminClient(...a),
}))
vi.mock('@/lib/ai-grammar/active', () => ({
  accountState: (...a: unknown[]) => accountState(...a),
  noteAccountCheckUnavailable: () => "Couldn't check your account — try again.",
}))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit-log')>()),
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
}))
vi.mock('../load-head-sas', () => ({
  loadClientHeadSas: (...a: unknown[]) => loadClientHeadSas(...a),
  loadHeadSasByClient: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
// Heavy imports the module pulls in that are irrelevant here.
vi.mock('@/lib/screening/data', () => ({ upsertScreeningCriteriaFromForm: vi.fn() }))
vi.mock('@/lib/experience/load', () => ({ loadExperienceData: vi.fn() }))

import { setClientHeadSas } from '../actions'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import type { HeadSaRow } from '../head-sa-row'

const ROW = (over: Partial<HeadSaRow> = {}): HeadSaRow => ({
  employeeId: 'e1', fullName: 'Manorek', employeeType: 'sa', status: 'on_duty',
  hasSupervisorRole: true, linked: true, hasUsableLogin: true, ...over,
})

const ACTOR = 'actor-1'
const CLIENT = 'client-1'

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue(undefined)
  getAuthUser.mockResolvedValue({ id: ACTOR })
  requireSectionEdit.mockResolvedValue({ ok: true })
  accountState.mockResolvedValue('active')
  createAdminClient.mockReturnValue({ rpc: (...a: unknown[]) => adminRpc(...a) })
  adminRpc.mockResolvedValue({ data: { before: ['e0'], after: ['e1', 'e2'] }, error: null })
  loadClientHeadSas.mockResolvedValue([ROW(), ROW({ employeeId: 'e2', fullName: 'Jaymon A.' })])
})

describe('setClientHeadSas', () => {
  it('refuses a read-only admin before touching the RPC', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only' })
    expect(await setClientHeadSas(CLIENT, ['e1'])).toEqual({ error: 'Read-only' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(adminRpc).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses when no signed-in user can be resolved', async () => {
    getAuthUser.mockResolvedValue(null)
    expect(await setClientHeadSas(CLIENT, ['e1'])).toEqual({ error: 'Not authenticated.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('refuses an inactive account without creating the service-role client', async () => {
    accountState.mockResolvedValue('inactive')
    expect(await setClientHeadSas(CLIENT, ['e1'])).toEqual({ error: 'Your account is not active.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(adminRpc).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('an unverifiable account (failed check) says "try again", never "not active", and still writes nothing', async () => {
    accountState.mockResolvedValue('unknown')
    expect(await setClientHeadSas(CLIENT, ['e1'])).toEqual({ error: "Couldn't check your account — try again." })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(adminRpc).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('surfaces the RPC\'s known error text and writes no audit row', async () => {
    adminRpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'Only SAs can be head SA' } })
    expect(await setClientHeadSas(CLIENT, ['e1'])).toEqual({ error: 'Only SAs can be head SA' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('hides an unknown RPC error behind a generic message', async () => {
    adminRpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'relation "x" exploded' } })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await setClientHeadSas(CLIENT, ['e1'])
    expect(res).toEqual({ error: 'Could not save the head SA list — try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(err).toHaveBeenCalledWith('[head-sa] set_client_head_sas failed', expect.objectContaining({ code: 'XX000', error: expect.objectContaining({ message: 'relation "x" exploded' }) }))
    err.mockRestore()
  })

  it('calls the RPC on the service-role client, audits before/after from the RPC result, revalidates', async () => {
    const res = await setClientHeadSas(CLIENT, ['e1', 'e2'])
    expect(res).toEqual({ ok: true, data: [ROW(), ROW({ employeeId: 'e2', fullName: 'Jaymon A.' })] })
    expect(adminRpc).toHaveBeenCalledWith('set_client_head_sas', {
      p_client_id: CLIENT, p_employee_ids: ['e1', 'e2'], p_actor: ACTOR,
    })
    // The RPC is not granted to `authenticated`: the session client must never call it.
    expect(sessionRpc).not.toHaveBeenCalledWith('set_client_head_sas', expect.anything())
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: AUDIT_ACTIONS.client.head_sas_set,
      resourceType: 'client',
      resourceId: CLIENT,
      metadata: { before: ['e0'], after: ['e1', 'e2'] },
    })
    expect(AUDIT_ACTIONS.client.head_sas_set).toBe('client.head_sas.set')
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/companies')
  })

  it('returns recomputed rows including a login warning (session client, for that client)', async () => {
    const warned = ROW({ employeeId: 'e2', fullName: 'Jaymon A.', hasSupervisorRole: false })
    loadClientHeadSas.mockResolvedValue([ROW(), warned])
    const res = await setClientHeadSas(CLIENT, ['e1', 'e2'])
    expect(res).toEqual({ ok: true, data: [ROW(), warned] })
    expect(loadClientHeadSas).toHaveBeenCalledWith(expect.objectContaining({ rpc: expect.any(Function) }), CLIENT)
    expect(createAdminClient).toHaveBeenCalledTimes(1) // the recompute does not use the service role
  })

  it('still succeeds when the recompute read fails, with neutral rows and no invented clean flags', async () => {
    loadClientHeadSas.mockResolvedValue(null)
    const res = await setClientHeadSas(CLIENT, ['e1', 'e2'])
    expect(res).toMatchObject({ ok: true })
    const data = (res as { data: HeadSaRow[] }).data
    expect(data.map((r) => r.employeeId)).toEqual(['e1', 'e2'])
    for (const r of data) {
      expect(r.unverified).toBe('unavailable')
      expect(r.hasUsableLogin).toBe(false)
      expect(r.linked).toBe(false)
    }
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
  })
})
