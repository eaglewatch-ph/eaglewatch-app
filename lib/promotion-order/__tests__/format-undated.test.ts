import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// An undated Promotion Order is dated "today" — the request's PHT day. Between 00:00 and 08:00 PHT the UTC day is
// still yesterday, so a `new Date()` fallback put yesterday on the document, its reference number and its filename.
const tables: Record<string, unknown[]> = {
  detachments: [{ id: 'd1', name: 'Store One', address_1: null, address_2: null, city: null, promotion_order_date: null }],
  detachment_supervisors: [],
  promotion_order_signatories: [],
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      const res = { data: tables[t] ?? [], error: null }
      const chain: any = new Proxy({}, { get: (_x, k) => (k === 'then' ? (ok: (v: unknown) => void) => ok(res) : () => chain) })
      return chain
    },
  }),
}))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => [] }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-10', getRequestNow: () => Date.parse('2026-10-09T17:30:00Z') }))

import { loadPromotionOrderData, formatFilenameDate } from '../format'

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-10-09T17:30:00Z')) }) // 01:30 PHT on 10-10
afterEach(() => { vi.useRealTimers() })

describe('undated Promotion Order at 01:30 PHT', () => {
  it('dates the document, reference number and filename with the PHT day, not the UTC one', async () => {
    const data = await loadPromotionOrderData('d1')
    expect(data).not.toBeNull()
    expect(data!.dateRaw).toBeNull()
    expect(data!.date).toBe('October 10, 2026')
    expect(data!.referenceNumber).toMatch(/^PO-20261010-/)
    expect(formatFilenameDate(data!.asOfDate)).toBe('2026-10-10')
  })
  it('an explicit date still wins', async () => {
    const data = await loadPromotionOrderData('d1', '2026-06-06')
    expect(data!.date).toBe('June 6, 2026')
    expect(data!.referenceNumber).toMatch(/^PO-20260606-/)
    expect(formatFilenameDate(data!.asOfDate)).toBe('2026-06-06')
  })
})
