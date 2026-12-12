import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from './fake-supabase'
import { computeAllowanceRow } from '@/lib/allowance/compute-pure'

const h = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, today: '2026-10-14' }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeSupabase(h.tables) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => h.today }))
const TIERS = [[4, 600], [7, 1000], [11, 2000], [21, 3000]].map(([threshold, amount]) => ({
  version: 1, effective_from: '2024-01-01', effective_to: null, threshold, amount, per_guard_addl: 100,
}))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => TIERS }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => ({}) }))

import { computeAllowanceForDetachment, computeAllowanceForWrite } from '@/lib/allowance/compute'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const idof = (det: string, ds: number, ns: number) => ({
  id: `i-${det}`, detachment_id: det, post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
  ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])),
})
const detRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id.toUpperCase(), parent_detachment_id: null, status: 'operational', end_date: null, reliever_ratio: null, ...over,
})
const dc = (det: string) => ({
  id: `s-${det}`, detachment_id: det, employee_id: 'dc', position: 'Detachment Commander', shift: null,
  employees: { full_name: 'Dee Cee', guard_code: 'G1', status: 'active' },
})
const alw = (det: string, client: string | null) => ({
  id: `a-${det}`, detachment_id: det, employee_id: 'dc', client_subsidized: client, agency_subsidized: null, count_override: null,
  standard_override: null, effective_from: '2026-01-01', effective_to: null, updated_at: '2026-01-01T00:00:00Z',
})

beforeEach(() => { h.today = '2026-10-14' })

describe('computeAllowanceForDetachment on the loader (E2a Step 5)', () => {
  it('an unpooled row equals the legacy figures and carries no pool', async () => {
    h.tables = { detachments: [detRow('solo')], idof_entries: [idof('solo', 3, 4)], detachment_supervisors: [dc('solo')], detachment_supervisor_allowance: [alw('solo', '1000')] }
    const r = await computeAllowanceForDetachment({ detachmentId: 'solo' })
    const legacy = computeAllowanceRow({
      self: { employee_id: 'dc', position: 'Detachment Commander', shift: null }, siblings: [{ employee_id: 'dc', position: 'Detachment Commander', shift: null }],
      headcount: { ds_count: 3, ns_count: 4 }, tiers: TIERS,
      stored: { detachment_id: 'solo', employee_id: 'dc', client_subsidized: '1000', agency_subsidized: null, count_override: null, standard_override: null },
    })
    expect(r.headcount).toEqual({ ds_count: 3, ns_count: 4 })
    expect(r.headcountScope).toEqual({ kind: 'own' })
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({ ...legacy, client_subsidized: '1000', pool: null, full_name: 'Dee Cee' })
    expect(r.rows[0].handled).toBe(6)
  })

  it('a pooled main row is judged on the pool, but its editable inputs stay its OWN stored strings; headcountScope is returned', async () => {
    h.tables = {
      detachments: [detRow('m'), detRow('s', { parent_detachment_id: 'm' })],
      idof_entries: [idof('m', 0, 0), idof('s', 5, 5)],
      detachment_supervisors: [dc('m'), dc('s')],
      detachment_supervisor_allowance: [alw('m', '500'), alw('s', '1000')],
    }
    const r = await computeAllowanceForDetachment({ detachmentId: 'm' })
    expect(r.headcountScope).toMatchObject({ kind: 'pool-main', pooled: { ds_count: 5, ns_count: 5 } })
    expect(r.rows[0]).toMatchObject({ client_subsidized: '500', agency_subsidized: null, handled: 9, standard: '1000', total_actual: 1500 })
    expect(r.rows[0].pool).toMatchObject({ kind: 'main-pooled', included_total: 1000 })
    const sub = await computeAllowanceForDetachment({ detachmentId: 's' })
    expect(sub.headcountScope).toEqual({ kind: 'pool-sub', mainId: 'm', mainName: 'M' })
    expect(sub.rows[0]).toMatchObject({ client_subsidized: '1000', handled: null, standard: null, pool: { kind: 'counted-on-main' } })
  })

  it('pool membership is judged at TODAY (request clock), not at the historical report date (E-U1 / P2#3)', async () => {
    // 'old' ended 2026-10-01: live on the report date 2026-09-15, gone by "today" 2026-10-14.
    h.tables = {
      detachments: [detRow('m'), detRow('old', { parent_detachment_id: 'm', end_date: '2026-10-01' })],
      idof_entries: [idof('m', 2, 2), idof('old', 9, 9)],
      detachment_supervisors: [dc('m'), dc('old')],
      detachment_supervisor_allowance: [],
    }
    const r = await computeAllowanceForDetachment({ detachmentId: 'm', asOfDate: '2026-09-15' })
    expect(r.headcountScope).toEqual({ kind: 'own' })            // the ended sub is NOT pooled
    expect(r.rows[0]).toMatchObject({ handled: 3, pool: null })  // 2 + 2 - 1, as-of headcount of the main only
  })

  it('computeAllowanceForWrite on a sub returns its own rows plus its main\'s, from the same load', async () => {
    h.tables = {
      detachments: [detRow('m'), detRow('s', { parent_detachment_id: 'm' })],
      idof_entries: [idof('m', 0, 0), idof('s', 5, 5)],
      detachment_supervisors: [dc('m'), dc('s')],
      detachment_supervisor_allowance: [],
    }
    const w = await computeAllowanceForWrite('s')
    expect(w.mainId).toBe('m')
    expect(w.rows.map((x) => x.detachment_id)).toEqual(['s', 'm'])
    expect(w.rows[1]).toMatchObject({ handled: 9, standard: '1000' })
  })
})
