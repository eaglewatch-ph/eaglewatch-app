import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
const load = vi.fn()
vi.mock('@/lib/dmc/unsigned-dmc', () => ({ loadUnsignedDmc: (...a: unknown[]) => load(...a) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}), hasAdminClient: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-30' }))

import { getSaSignedDmcDue } from '../signed-dmc-due'

const row = (over: Record<string, unknown> = {}) => ({
  detachmentId: 'd1', detachmentName: 'Store One', clientId: 'c1', clientName: 'McDonalds', periodCode: '2426', periodStart: '2026-12-07', periodEnd: '2026-12-21',
  status: 'not_saved', dueDate: '2026-12-25', overdue: true, saName: null, ...over,
})
const session = (rpc: { data: unknown; error?: unknown; status?: number }) => ({ rpc: async () => ({ error: null, status: 200, ...rpc }) })

beforeEach(() => { vi.clearAllMocks() })

describe('getSaSignedDmcDue', () => {
  it('counts the owed store-periods, the overdue ones and the earliest due date, and loads only the SA\'s own stores', async () => {
    load.mockResolvedValue({ rows: [row(), row({ periodCode: '2427', dueDate: '2027-01-10', overdue: false, periodStart: '2026-12-22', periodEnd: '2027-01-06' })], clients: [], saEmployeeIds: {} })
    const r = await getSaSignedDmcDue(session({ data: ['d1'] }))
    expect(r).toMatchObject({ count: 2, overdueCount: 1, nearestDueDate: '2026-12-25' })
    expect(r.unavailable).not.toBe(true)
    expect(load).toHaveBeenCalledWith(expect.anything(), '2026-12-30', { storeIds: ['d1'] })
    expect((r as { clients: Array<{ href: string | null }> }).clients[0].href).toBe('/dashboard/reports/securityassistant/mcdonalds/dtr/dmc?periodStart=2026-12-07&periodEnd=2026-12-21')
  })

  it('does not count a period that is still open (the SA cannot attach a signed copy yet)', async () => {
    load.mockResolvedValue({ rows: [row({ status: 'period_open' })], clients: [], saEmployeeIds: {} })
    expect(await getSaSignedDmcDue(session({ data: ['d1'] }))).toMatchObject({ count: 0, overdueCount: 0, nearestDueDate: null })
  })

  it('a failed scope read or a failed list load is unavailable, never "0 due" (catches an SA told all is signed off a check that did not run)', async () => {
    expect(await getSaSignedDmcDue(session({ data: null, error: { message: 'x' } }))).toEqual({ unavailable: true })
    expect(await getSaSignedDmcDue(session({ data: null, status: 0 }))).toEqual({ unavailable: true })
    load.mockRejectedValue(new Error('read failed'))
    expect(await getSaSignedDmcDue(session({ data: ['d1'] }))).toEqual({ unavailable: true })
  })

  it('an admin previewing an SA is unavailable, never "All signed": the scope rpc answers {} for an admin-tier viewer (catches a zero shown under the previewed SA\'s name)', async () => {
    const rpc = vi.fn(async () => ({ data: [], error: null, status: 200 }))
    expect(await getSaSignedDmcDue({ rpc }, { preview: true })).toEqual({ unavailable: true })
    expect(rpc).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
  })

  it('an SA with no write-scope stores reads as a real zero without touching the list', async () => {
    expect(await getSaSignedDmcDue(session({ data: [] }))).toMatchObject({ count: 0, overdueCount: 0, nearestDueDate: null })
    expect(load).not.toHaveBeenCalled()
  })
})
