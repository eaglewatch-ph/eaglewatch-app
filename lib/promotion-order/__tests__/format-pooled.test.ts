import { describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ recorded: null as string | null, opts: null as unknown }))
const tables: Record<string, unknown[]> = {
  detachments: [{ id: 's36', name: '36th Site', address_1: null, address_2: null, city: null, promotion_order_date: null }],
  detachment_supervisors: [{ detachment_id: 's36', employee_id: 'dc', position: 'Detachment Commander', shift: null, promotion_order_label: null,
    employees: { full_name: 'Dee Cee', first_name: 'Dee', last_name: 'Cee', status: 'active' } }],
  promotion_order_signatories: [],
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => {
    const res = { data: tables[t] ?? [], error: null }
    const chain: any = new Proxy({}, { get: (_x, k) => (k === 'then' ? (ok: (v: unknown) => void) => ok(res) : () => chain) })
    return chain
  } }),
}))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => [{ version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 21, amount: 3000, per_guard_addl: 100 }] }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14', getRequestNow: () => Date.parse('2026-10-14T01:00:00Z') }))
// Omega-shaped pool: the order is for the SUB 's36' only, yet the DC is judged on the main's pool.
vi.mock('@/lib/allowance/pool-scope-loader', async () => {
  const { createPoolScope, allowanceKey, blankAllowance } = await import('@/lib/allowance/pool-scope')
  const { groupPools } = await import('@/lib/detachments/pools')
  const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
  const idof = (det: string, ds: number, ns: number) => ({ id: det, detachment_id: det, post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
    ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])) }) as never
  const row = (id: string, parent: string | null) => ({ id, name: id, parent_detachment_id: parent, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: null })
  return { loadPoolScope: async (_s: unknown, _ids: string[], _asOf: string, opts: unknown) => {
    h.opts = opts
    const { pools, poolOf } = groupPools([row('omega', null), row('s36', 'omega'), row('s37', 'omega')], '2026-10-14')
    const DC = { employee_id: 'dc', position: 'Detachment Commander' as const, shift: null }
    const storedByKey = new Map(h.recorded ? [[allowanceKey('s36', 'dc'), { ...blankAllowance('s36', 'dc'), client_subsidized: h.recorded }]] : [])
    const scope = createPoolScope({ asOf: '2026-10-14', pools, poolOf, nameById: new Map([['omega', 'Omega'], ['s36', '36th'], ['s37', '37th']]),
      idofsByDet: new Map([['s36', [idof('s36', 8, 8)]], ['s37', [idof('s37', 5, 5)]]]),
      supsByDet: new Map([['omega', [DC]], ['s36', [DC]], ['s37', [DC]]]), storedByKey })
    return { scope, supervisorRows: new Map(), storedByKey, memberIds: ['omega', 's36', 's37'] }
  } }
})

import { loadPromotionOrderData } from '../format'

describe('promotion order on a pooled sub (R3)', () => {
  it('prints the person\'s POOLED recorded actual once (recorded on the sub, counted on the main)', async () => {
    h.recorded = '2700'
    expect((await loadPromotionOrderData('s36'))!.rows[0].allowance_raw).toBe('2700')
  })
  it('with nothing recorded it falls back to the POOLED Standard (8+5 DS, 8+5 NS = 26 - 1 = 25 -> 3000), not the sub\'s own tier', async () => {
    h.recorded = null
    expect((await loadPromotionOrderData('s36'))!.rows[0].allowance_raw).toBe('3000')
  })
  it('E-R6/E-U1: reads the LEGACY stored rows (stored: "all") and judges pool topology at today, also for a dated order', async () => {
    h.recorded = null
    await loadPromotionOrderData('s36', '2026-10-01')
    expect(h.opts).toEqual({ stored: 'all', topologyDate: '2026-10-14' })
  })
})
