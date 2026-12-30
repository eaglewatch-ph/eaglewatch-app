import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  requireSettingsEdit: vi.fn(),
  upsert: vi.fn(),
  del: vi.fn(),
  rpc: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: h.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSettingsEdit: h.requireSettingsEdit }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ upsert: h.upsert, delete: () => ({ in: h.del }) }),
    rpc: h.rpc,
  }),
}))

import { saveSupportRates, saveTierVersion } from '../actions'

const RAW = 'canceling statement due to statement timeout; relation "app_settings" key (support_rate_cctv)'
const dbError = { code: '57014', message: RAW }

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.requireAdmin.mockReset().mockResolvedValue(undefined)
  h.requireSettingsEdit.mockReset().mockResolvedValue({})
  h.upsert.mockReset().mockResolvedValue({ error: null })
  h.del.mockReset().mockResolvedValue({ error: null })
  h.rpc.mockReset()
})

// The failure caught: the outer catch returned e.message, so any thrown non-auth error (a dropped connection, a library
// message naming a host or table) reached the admin's screen as-is.
describe('allowance-tiers actions: a thrown error', () => {
  it('lets a "Forbidden" gate denial through to the user', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await saveSupportRates({})).toEqual({ error: 'Forbidden: admin role required' })
    expect(await saveTierVersion({ effectiveFrom: '2027-01-01', expectedVersion: null, rows: [{ threshold: 1, amount: 1, per_guard_addl: 0 }] }))
      .toEqual({ error: 'Forbidden: admin role required' })
  })

  it('never shows any other thrown text', async () => {
    h.requireSettingsEdit.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.5:5432'))
    const a = await saveSupportRates({})
    const b = await saveTierVersion({ effectiveFrom: '2027-01-01', expectedVersion: null, rows: [{ threshold: 1, amount: 1, per_guard_addl: 0 }] })
    for (const r of [a, b]) {
      expect(r).toHaveProperty('error')
      expect((r as { error: string }).error).not.toMatch(/ECONNREFUSED|10\.0\.0\.5/)
    }
  })
})

// The failure caught: with no version in use, a start date inside the finished ones was answered with "not before the current
// tiers start", though none are current.
describe('saveTierVersion: a start date before the previous tiers end', () => {
  it('says so', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'The start date is before the previous tiers end.' } })
    expect(await saveTierVersion({ effectiveFrom: '2027-01-01', expectedVersion: 8, rows: [{ threshold: 1, amount: 1, per_guard_addl: 0 }] }))
      .toEqual({ error: 'The start date is before the previous tiers end.' })
  })
})

// The failure caught: everything but digits was stripped before Number(), so "abc" or a lone "₱" became 0 and saved a ₱0 rate.
describe('saveSupportRates: an amount that is not a number', () => {
  it.each(['abc', 'TBD', '₱', '-5', '0.0000001', '1500.999', '1000000000000000000000'])('refuses %j and writes nothing', async (raw) => {
    expect(await saveSupportRates({ 'Safety Marshal': raw, CCTV: '' })).toEqual({ error: 'Safety Marshal: enter a valid amount, or leave blank to clear.' })
    expect(h.upsert).not.toHaveBeenCalled()
    expect(h.del).not.toHaveBeenCalled()
  })

  // The failure caught: a request without a role's field was read as a blank box and deleted that role's stored rate.
  it('refuses a request without a role\'s field and writes nothing', async () => {
    expect(await saveSupportRates({ CCTV: '1500' })).toEqual({ error: 'Safety Marshal: enter a valid amount, or leave blank to clear.' })
    expect(h.upsert).not.toHaveBeenCalled()
    expect(h.del).not.toHaveBeenCalled()
  })

  it('stores "₱1,500" as 1500', async () => {
    expect(await saveSupportRates({ 'Safety Marshal': '₱1,500', CCTV: '' })).toEqual({ ok: true })
    expect(h.upsert).toHaveBeenCalledWith([{ key: 'allowance.support_rate.safety_marshal', value: '1500' }], { onConflict: 'key' })
  })
})

// The failure caught: the two writes are separate requests, so a failed clear after a good save told the admin only
// "Failed to clear: <raw>", reading as if nothing was saved, and the raw text reached the screen.
describe('saveSupportRates: a database error', () => {
  const input = { 'Safety Marshal': '500', CCTV: '' }

  it('a failed save shows fixed text, not the database message', async () => {
    h.upsert.mockResolvedValue({ error: dbError })
    const r = (await saveSupportRates(input)) as { error: string }
    expect(r.error).not.toContain(RAW)
    expect(r.error).not.toMatch(/timeout|app_settings/)
    expect(h.del).not.toHaveBeenCalled()
  })

  it('a failed clear after a good save says the new amounts were saved and to reload', async () => {
    h.del.mockResolvedValue({ error: dbError })
    const r = (await saveSupportRates(input)) as { error: string }
    expect(h.upsert).toHaveBeenCalledTimes(1)
    expect(r.error).toMatch(/new amounts were saved/i)
    expect(r.error).toMatch(/reload/i)
    expect(r.error).not.toMatch(/timeout|app_settings/)
  })

  it('a failed clear with nothing saved before it does not claim anything was saved', async () => {
    h.del.mockResolvedValue({ error: dbError })
    const r = (await saveSupportRates({ 'Safety Marshal': '', CCTV: '' })) as { error: string }
    expect(h.upsert).not.toHaveBeenCalled()
    expect(r.error).not.toMatch(/were saved/i)
  })
})
