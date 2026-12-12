import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ getAdminAccess: vi.fn(), rpc: vi.fn(), revalidatePath: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidatePath }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/accessibility/address-check/hr-loader', () => ({ loadAddressCheckHistory: vi.fn() }))

import { ruleAddressCase, hrDecideAddress } from '../actions'
import { NOT_ADMIN, STALE_ADDRESS } from '../messages'

const CASE = '11111111-1111-4111-8111-111111111111'
const CHECK = '22222222-2222-4222-8222-222222222222'
const ADMIN = { userId: 'u-1', isAdmin: true, isActive: true, profileReadFailed: false }
const EXPECTED = { street: '12 Rizal St', barangay: 'Uno', city: 'Cebu City' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.getAdminAccess.mockResolvedValue(ADMIN)
  h.rpc.mockResolvedValue({ data: { ok: true, code: 'ok' }, error: null })
})

// The address of a guard is overwritten by these calls. A non-admin who reached the action (a stale tab, a hand-made POST) must get a sentence
// and NO database call: the SQL functions also check, but this is the first of the two gates.
describe('HR address actions: who may call', () => {
  it('refuses_non_admin: no database call', async () => {
    h.getAdminAccess.mockResolvedValue({ ...ADMIN, isAdmin: false })
    expect(await ruleAddressCase({ caseId: CASE, ruling: 'keep_old', expected: EXPECTED })).toEqual({ error: NOT_ADMIN })
    expect(await hrDecideAddress({ checkId: CHECK, version: 0, ruling: 'confirm', expected: EXPECTED })).toEqual({ error: NOT_ADMIN })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('refuses_inactive_admin: an admin-tier profile that is no longer active gets no database call', async () => {
    h.getAdminAccess.mockResolvedValue({ ...ADMIN, isActive: false })
    expect(await ruleAddressCase({ caseId: CASE, ruling: 'keep_old', expected: EXPECTED })).toEqual({ error: NOT_ADMIN })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('restricted_classification_admin_allowed: any active admin rules, whatever Deployment restrictions their classification carries', async () => {
    // The gate reads only isAdmin + isActive: a classification that restricts Deployment (access.restrictions) is not consulted (owner 2026-12-05).
    h.getAdminAccess.mockResolvedValue({ ...ADMIN, restrictions: new Set(['hr_clerk:deployment:all']), classifications: ['hr_clerk'] })
    expect(await ruleAddressCase({ caseId: CASE, ruling: 'keep_old', expected: EXPECTED })).toEqual({ ok: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc.mock.calls[0][1].p_actor_user_id).toBe('u-1')
  })
})

describe('HR address actions: what they send and say', () => {
  it('passes_expected_fields_separately: three arguments, never one joined string (a b / c vs a / b c)', async () => {
    await ruleAddressCase({ caseId: CASE, ruling: 'accept_flagged', expected: { street: 'a b', barangay: 'c', city: 'Cebu City' } })
    const a = h.rpc.mock.calls[0][1]
    expect(h.rpc.mock.calls[0][0]).toBe('accessibility_address_rule')
    expect([a.p_expected_street, a.p_expected_barangay, a.p_expected_city]).toEqual(['a b', 'c', 'Cebu City'])
    expect(a.p_street).toBeNull() // a typed address rides only on the typed ruling
  })

  it('a typed ruling sends the typed lines; hr_decide sends the check version', async () => {
    await hrDecideAddress({ checkId: CHECK, version: 3, ruling: 'typed', expected: EXPECTED, street: '9 Mabini St', barangay: 'Dos', city: 'Mandaue City' })
    expect(h.rpc.mock.calls[0][0]).toBe('accessibility_address_hr_decide')
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_check_id: CHECK, p_expected_version: 3, p_ruling: 'typed', p_street: '9 Mabini St', p_barangay: 'Dos', p_city: 'Mandaue City' })
  })

  it('maps_stale_code_to_sentence: a changed address reads as the refresh sentence, never the code', async () => {
    h.rpc.mockResolvedValue({ data: { ok: false, code: 'stale' }, error: null })
    expect(await ruleAddressCase({ caseId: CASE, ruling: 'keep_old', expected: EXPECTED })).toEqual({ error: STALE_ADDRESS })
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  it('a lock timeout reads as the busy sentence and a success repaints both routes', async () => {
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '55P03' } })
    const busy = await ruleAddressCase({ caseId: CASE, ruling: 'keep_old', expected: EXPECTED })
    expect(busy).toEqual({ error: 'The guard list is being updated. Please try again in a minute.' })
    expect(await ruleAddressCase({ caseId: CASE, ruling: 'keep_old', expected: EXPECTED })).toEqual({ ok: true })
    expect(h.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/address-flags')
    expect(h.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/deployment/accessibility')
  })
})
