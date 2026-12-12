import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/__tests__/lib/allowance/fake-supabase'

const h = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => [{ version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 4, amount: 600, per_guard_addl: 100 }] }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14', getRequestNow: () => Date.parse('2026-10-14T01:00:00Z') }))
import { loadPromotionOrderData } from '../format'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const tables = (alw: Record<string, unknown>[]) => ({
  detachments: [{ id: 'd1', name: 'Solo Store', address_1: null, address_2: null, city: null, promotion_order_date: null, parent_detachment_id: null, status: 'operational', end_date: null, reliever_ratio: null }],
  detachment_supervisors: [{ id: 's1', detachment_id: 'd1', employee_id: 'dc', position: 'Detachment Commander', shift: null, promotion_order_label: null,
    employees: { full_name: 'Dee Cee', first_name: 'Dee', last_name: 'Cee', status: 'active' } }],
  promotion_order_signatories: [], supervisor_profiles: [],
  idof_entries: [{ id: 'i1', detachment_id: 'd1', post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
    ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, 8], [`${d}_ns_count`, 8]])) }],
  detachment_supervisor_allowance: alw,
})
const row = (id: string, client: string, over: Record<string, unknown> = {}) => ({ id, detachment_id: 'd1', employee_id: 'dc', client_subsidized: client, agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2026-01-01', effective_to: null, ...over })

describe('unpooled promotion order is unchanged (R9, E-R6)', () => {
  it('an order dated 2026-10-01 still prints an actual first recorded 2026-10-14 (legacy: no effective-date filter)', async () => {
    h.client = fakeSupabase(tables([row('r1', '1500', { effective_from: '2026-10-14' })]) as never)
    expect((await loadPromotionOrderData('d1', '2026-10-01'))!.rows[0].allowance_raw).toBe('1500')
  })
  it('with a closed older range and an open newer one, the newer row wins (R9 qualified: duplicate-row winner = latest effective_from, then updated_at, then id)', async () => {
    h.client = fakeSupabase(tables([row('r1', '1000', { effective_to: '2026-10-13' }), row('r2', '1500', { effective_from: '2026-10-14' })]) as never)
    expect((await loadPromotionOrderData('d1'))!.rows[0].allowance_raw).toBe('1500')
  })
  it('the newer row wins even when UUID order opposes it (the old row has the GREATER id; legacy "last returned" could print 1000)', async () => {
    h.client = fakeSupabase(tables([row('zz-old', '1000', { effective_from: '2025-01-01', effective_to: '2026-10-13' }), row('aa-new', '1500', { effective_from: '2026-10-14' })]) as never)
    expect((await loadPromotionOrderData('d1'))!.rows[0].allowance_raw).toBe('1500')
  })
  it('no actual recorded -> the Standard (8+8 = 16 - 1 = 15 -> tier 600)', async () => {
    h.client = fakeSupabase(tables([]) as never)
    expect((await loadPromotionOrderData('d1'))!.rows[0].allowance_raw).toBe('600')
  })
})
