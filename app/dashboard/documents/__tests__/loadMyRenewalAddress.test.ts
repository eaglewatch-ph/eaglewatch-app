import { describe, expect, it, vi, beforeEach } from 'vitest'

// The guard's own address loader: self-scoped. Failures caught: a guard reading ANOTHER employee's home address through the upload dialog's loader,
// and an own-row read being refused. Real loadAddressForUpload runs; only the database reads are stubbed.
vi.mock('server-only', () => ({}))
const h = vi.hoisted(() => ({ reads: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({
  // ONE row read carries the gate fields and the address
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { h.reads(['11111111-1111-4111-8111-111111111111']); return { data: { id: '11111111-1111-4111-8111-111111111111', detachment_id: 'd', status: 'on_duty', street: '1 Sample St', barangay: null, city: 'Sample City', province: null }, error: null } } }) }) }) }),
}))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async () => ({ employeeId: '11111111-1111-4111-8111-111111111111', readFailed: false }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/doc201/renewal-submit', () => ({ performRenewalSubmit: vi.fn(), performRenewalWithdraw: vi.fn() }))
vi.mock('@/lib/option-lists/load', () => ({ loadCityOptionsForSession: async () => [{ id: 'c', label: 'Sample City' }] }))

import { loadMyRenewalAddress } from '../actions'

const MINE = '11111111-1111-4111-8111-111111111111'
beforeEach(() => h.reads.mockClear())

describe('loadMyRenewalAddress', () => {
  it('DENY: asking for another employee is refused before any address is read', async () => {
    const res = await loadMyRenewalAddress('22222222-2222-4222-8222-222222222222', 'nbi_clearance')
    expect(res).toEqual({ error: 'You can only submit renewals for your own documents.' })
    expect(h.reads).not.toHaveBeenCalled()
  })

  it('ALLOW: the guard gets their own address, the snapshot and the city suggestions', async () => {
    const res = await loadMyRenewalAddress(MINE, 'police_clearance')
    expect(res).toMatchObject({ ok: true, data: { address: { street: '1 Sample St', city: 'Sample City' }, cities: ['Sample City'] } })
    expect(h.reads).toHaveBeenCalledWith([MINE])
  })

  it('a non-address document returns null without reading', async () => {
    expect(await loadMyRenewalAddress(MINE, 'medical_cert')).toEqual({ ok: true, data: null })
    expect(h.reads).not.toHaveBeenCalled()
  })
})
