import { describe, it, expect, vi, beforeEach } from 'vitest'

// A failed query must surface as a load failure, never as an empty / default-signatory order that looks real.
type Res = { data: unknown; error: unknown }
let tables: Record<string, Res>
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      const res = tables[t] ?? { data: [], error: null }
      const chain: any = new Proxy({}, { get: (_x, k) => (k === 'then' ? (ok: (v: unknown) => void) => ok(res) : () => chain) })
      return chain
    },
  }),
}))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => [] }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-10', getRequestNow: () => Date.parse('2026-10-10T01:00:00Z') }))

import { loadPromotionOrderData, PromotionOrderLoadError } from '../format'

const ok = (data: unknown): Res => ({ data, error: null })
const DET = { id: 'd1', name: 'Store One', address_1: null, address_2: null, city: null, promotion_order_date: null }
const sup = (employee_id: string, status: string) => ({
  detachment_id: 'd1', employee_id, position: 'Supervisor', shift: 'DS', promotion_order_label: null,
  employees: { full_name: `Person ${employee_id}`, first_name: null, last_name: null, status },
})

beforeEach(() => {
  tables = {
    detachments: ok([DET]),
    detachment_supervisors: ok([]),
    promotion_order_signatories: ok([]),
    supervisor_profiles: ok([]),
  }
})

describe('loadPromotionOrderData query errors', () => {
  for (const table of ['detachments', 'detachment_supervisors', 'promotion_order_signatories', 'supervisor_profiles']) {
    it(`rejects with PromotionOrderLoadError when the ${table} query fails`, async () => {
      tables[table] = { data: null, error: { message: 'boom' } }
      await expect(loadPromotionOrderData('d1')).rejects.toBeInstanceOf(PromotionOrderLoadError)
    })
  }
  it('still returns null (not an error) when the detachment simply does not exist', async () => {
    tables.detachments = ok([])
    await expect(loadPromotionOrderData('d1')).resolves.toBeNull()
  })
})

describe('loadPromotionOrderData empty-order bookkeeping', () => {
  it('counts nobody assigned as zero permanently-out rows', async () => {
    const data = await loadPromotionOrderData('d1')
    expect(data!.rows).toHaveLength(0)
    expect(data!.permanentOutCount).toBe(0)
    expect(data!.siteNames).toEqual(['Store One'])
  })
  it('counts the permanent-out assignments it drops so the page can say why the sheet is empty', async () => {
    tables.detachment_supervisors = ok([sup('e1', 'resigned'), sup('e2', 'dismissed')])
    const data = await loadPromotionOrderData('d1')
    expect(data!.rows).toHaveLength(0)
    expect(data!.permanentOutCount).toBe(2)
  })
  it('leaves active people on the sheet', async () => {
    tables.detachment_supervisors = ok([sup('e1', 'resigned'), sup('e2', 'active')])
    const data = await loadPromotionOrderData('d1')
    expect(data!.rows.map((r) => r.employee_id)).toEqual(['e2'])
    expect(data!.permanentOutCount).toBe(1)
  })
})
