import { describe, expect, it, vi, beforeEach } from 'vitest'

// HR's address loader for the profile's "File renewal" dialog: same gate as submitProfileDoc201Renewal. Failures caught: a view-only HR user (or any
// non-HR caller) reading a guard's home address, and a permitted HR user being refused.
vi.mock('server-only', () => ({}))
const h = vi.hoisted(() => ({ gateOk: true, reads: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => (h.gateOk ? { ok: true } : { ok: false, error: 'Not allowed.' }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'hr-1' } } }) } }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { h.reads(['11111111-1111-4111-8111-111111111111']); return { data: { id: '11111111-1111-4111-8111-111111111111', detachment_id: 'd', status: 'on_duty', street: '1 Sample St', barangay: null, city: 'Sample City', province: null }, error: null } } }) }) }) }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/doc201/renewal-submit', () => ({ performRenewalSubmit: vi.fn() }))
vi.mock('@/lib/option-lists/load', () => ({ loadCityOptionsForSession: async () => [] }))

import { loadProfileRenewalAddress } from '../[id]/doc201-renewal-actions'

const ID = '11111111-1111-4111-8111-111111111111'
beforeEach(() => { h.gateOk = true; h.reads.mockClear() })

describe('loadProfileRenewalAddress', () => {
  it('DENY: a caller without human-resources edit gets an error and no address read', async () => {
    h.gateOk = false
    expect(await loadProfileRenewalAddress(ID, 'nbi_clearance')).toEqual({ error: 'Not allowed.' })
    expect(h.reads).not.toHaveBeenCalled()
  })

  it('ALLOW: HR gets the address and its snapshot; a non-address key returns null without reading', async () => {
    expect(await loadProfileRenewalAddress(ID, 'lesc')).toMatchObject({ ok: true, data: { address: { street: '1 Sample St' }, snapshot: expect.stringMatching(/^[0-9a-f]{64}$/) } })
    h.reads.mockClear()
    expect(await loadProfileRenewalAddress(ID, 'drug_test')).toEqual({ ok: true, data: null })
    expect(h.reads).not.toHaveBeenCalled()
  })
})
