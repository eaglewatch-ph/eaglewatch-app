import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from './fake-supabase'

// The allowance review is date-aware at `asOf`: a store that auto-closed is still reviewed for dates up to its last day (and outside any
// closed period of a reopened store), and drops off after.
const h = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => [] }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-30' }))

import { getAllowanceReview } from '@/lib/allowance/review'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const det = (id: string, status: string, end_date: string | null) => ({
  id, name: `Store ${id}`, client_id: 'c1', city: 'Pasig', area: 'NCR', status, end_date, parent_detachment_id: null, reliever_ratio: null,
  clients: { name: 'Omega Corp' },
})
const sup = (d: string) => ({
  id: `ds-${d}`, detachment_id: d, employee_id: `e-${d}`, position: 'Detachment Commander', shift: null,
  employees: { full_name: `Dc ${d}`, guard_code: `G-${d}`, status: 'active' }, detachments: { id: d, name: `Store ${d}` },
})
const idof = (d: string) => ({
  id: `i-${d}`, detachment_id: d, post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
  ...Object.fromEntries(DAYS.flatMap((x) => [[`${x}_ds_count`, 1], [`${x}_ns_count`, 1]])),
})

function use(closures: unknown[] = []) {
  const ids = ['open', 'closed']
  h.client = fakeSupabase({
    detachments: [det('open', 'operational', null), det('closed', 'terminated', '2026-10-20'), det('legacy', 'terminated', null)],
    detachment_supervisors: ids.map(sup),
    detachment_supervisor_allowance: [],
    idof_entries: ids.map(idof),
    clients: [{ id: 'c1', name: 'Omega Corp' }],
    supervisor_profiles: [],
    detachment_closures: closures as never[],
  } as never)
}
const stores = async (asOf: string) => [...new Set((await getAllowanceReview(asOf)).rows.map((r) => r.detachment_id))].sort()

beforeEach(() => use())

describe('getAllowanceReview — stores served on asOf', () => {
  it('lists an auto-closed store on and before its last day', async () => {
    expect(await stores('2026-10-20')).toEqual(['closed', 'open'])
    expect(await stores('2026-10-01')).toEqual(['closed', 'open'])
  })
  it('drops it the day after its last day; a terminated store with no last day is never listed', async () => {
    expect(await stores('2026-10-21')).toEqual(['open'])
  })
  it('drops it on a day inside a closed period of a reopened store', async () => {
    use([{ id: 'x1', detachment_id: 'closed', closed_from: '2026-10-05', closed_to: '2026-10-08' }])
    expect(await stores('2026-10-06')).toEqual(['open'])
    expect(await stores('2026-10-09')).toEqual(['closed', 'open'])
  })
})
