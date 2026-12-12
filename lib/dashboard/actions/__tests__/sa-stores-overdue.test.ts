// getSaStoresOverdueData reads the SP tables by inspected_at (visit start; submitted_at for legacy rows), so a visit filed
// late counts at the visit, not the filing. Synthetic rows through a fake client; the clock is pinned via getRequestTodayPHT.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
const state: { tables: Record<string, Row[]>; selects: Record<string, string>; gte: Record<string, [string, string]> } = {
  tables: {}, selects: {}, gte: {},
}

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from(table: string) {
      const b: Record<string, unknown> = {}
      for (const m of ['in', 'eq', 'is']) b[m] = () => b
      b.select = (cols: string) => { state.selects[table] = cols; return b }
      b.gte = (col: string, v: string) => { state.gte[table] = [col, v]; return b }
      b.then = (res: (v: unknown) => unknown) => res({ data: state.tables[table] ?? [], error: null })
      return b
    },
  }),
}))

import { getSaStoresOverdueData } from '../sa-stores-overdue'

const DETS = [{ id: 'st1', name: 'Store One', status: 'single_post', client_id: 'c1', clients: { name: 'McDonalds' } }]

beforeEach(() => {
  state.selects = {}
  state.gte = {}
  state.tables = { clients: [{ id: 'c1', name: 'McDonalds' }], detachments: DETS }
})

describe('getSaStoresOverdueData (SP recency by inspected_at)', () => {
  it('selects and bounds the lookback on inspected_at for both SP tables', async () => {
    await getSaStoresOverdueData()
    for (const t of ['sa_inspections_sp', 'sa_inspections_planet_sports_sp']) {
      expect(state.selects[t]).toBe('store_id, inspected_at')
      expect(state.gte[t][0]).toBe('inspected_at')
    }
  })

  it('a visit made 20 days ago but filed today is overdue (counts at the visit)', async () => {
    state.tables.sa_inspections_sp = [{ store_id: 'st1', inspected_at: '2026-10-16T02:00:00+00:00' }]
    const r = await getSaStoresOverdueData()
    expect(r.heroNum).toBe(1)
    expect(r.items[0].rightLabel).toBe('+6d')
  })

  it('a late-filed OLDER visit does not beat a newer inspection', async () => {
    state.tables.sa_inspections_sp = [{ store_id: 'st1', inspected_at: '2026-11-03T02:00:00+00:00' }]
    state.tables.sa_inspections_planet_sports_sp = [{ store_id: 'st1', inspected_at: '2026-10-10T02:00:00+00:00' }]
    expect((await getSaStoresOverdueData()).heroNum).toBe(0)
  })

  it('flips at the 14-day boundary (PHT day of the visit start)', async () => {
    // today 2026-11-05: visit on 10-22 PHT = 14 days -> not overdue; 10-21 PHT = 15 days -> +1d overdue
    state.tables.sa_inspections_sp = [{ store_id: 'st1', inspected_at: '2026-10-22T01:00:00+00:00' }]
    expect((await getSaStoresOverdueData()).heroNum).toBe(0)
    state.tables.sa_inspections_sp = [{ store_id: 'st1', inspected_at: '2026-10-21T01:00:00+00:00' }]
    const r = await getSaStoresOverdueData()
    expect(r.heroNum).toBe(1)
    expect(r.items[0].rightLabel).toBe('+1d')
  })

  it('an overnight dated row counts on its START day (23:30 PHT on 10-21 = 15:30Z)', async () => {
    state.tables.sa_inspections_sp = [{ store_id: 'st1', inspected_at: '2026-10-21T15:30:00+00:00' }]
    const r = await getSaStoresOverdueData()
    expect(r.heroNum).toBe(1)
    expect(r.items[0].rightLabel).toBe('+1d')
  })
})
