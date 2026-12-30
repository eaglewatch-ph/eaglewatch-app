// The readers beside the approvals list. Failures caught: a failed duty, site or SA read shown as smaller counts; an older open case hidden by
// the month picker; a duty of the next month counted in this one; a site only an advance request has shown as "No SA assigned"; a read that
// bypasses RLS (admin client).
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const m = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  failing: new Set<string>(),
  admin: vi.fn(() => { throw new Error('the service-role client must not be used') }),
}))

// Applies the filters, so a wrong bound or status list shows up in the rows that come back.
function builder(table: string) {
  const filters: ((r: Row) => boolean)[] = []
  const chain: Record<string, unknown> = {}
  const add = (test: (r: Row) => boolean) => { filters.push(test); return chain }
  chain.select = () => chain
  chain.order = () => chain
  chain.eq = (column: string, value: unknown) => add((r) => r[column] === value)
  chain.in = (column: string, values: unknown[]) => add((r) => values.includes(r[column]))
  chain.gte = (column: string, value: string) => add((r) => String(r[column]) >= value)
  chain.lt = (column: string, value: string) => add((r) => String(r[column]) < value)
  const answer = () => m.failing.has(table)
    ? { data: null, error: { message: 'boom' }, status: 500 }
    : { data: (m.tables[table] ?? []).filter((r) => filters.every((f) => f(r))), error: null, status: 200 }
  chain.range = async () => answer()
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(answer()).then(resolve, reject)
  return chain
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: builder }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.admin }))

import { sasOfSite, siteIdsForSas } from '../overview'
import { loadSasBySite, loadSevenDayOverview } from '../overview-load'
import { NO_SA } from '../summary'
import type { SevenDayAdvance } from '../types'

const dutyRow = (id: string, status: string, work_date: string, over: Row = {}) => ({
  id, client_kind: 'planet-sports', guard_id: 'g1', work_date, detachment_id: 's1', streak_start: '2027-01-04', status, current_submission_id: null,
  employees: { full_name: 'Guard Sample', last_name: 'Sample', first_name: 'Guard', guard_code: 'G-0001' }, seven_day_submissions: null, ...over,
})
const saRow = (id: string, detachment_id: string) => ({ id, detachment_id, position: 'Security Assistant', employee_id: `sa-${id}`, employees: { full_name: `Sample SA ${id}` } })

beforeEach(() => {
  m.admin.mockClear()
  m.failing.clear()
  m.tables = {
    seven_day_duties: [
      dutyRow('old-pending', 'pending_sa', '2026-09-03'),
      dutyRow('old-returned', 'returned', '2026-10-03'),
      dutyRow('first', 'approved', '2026-12-01'),
      dutyRow('last', 'rejected', '2026-12-31'),
      dutyRow('before', 'approved', '2026-11-30'),
      dutyRow('after', 'approved', '2027-01-01'),
      dutyRow('waiting', 'for_approval', '2026-12-10'),
      dutyRow('void', 'void', '2026-12-10'),
    ],
    detachments: [{ id: 's1', name: 'Store One', status: 'operational' }],
    detachment_supervisors: [saRow('1', 's1'), saRow('2', 's-advance'), { ...saRow('3', 's-none'), position: 'Detachment Commander' }],
  }
})

describe('loadSevenDayOverview', () => {
  it('reads open days of any date and decided days of the picked month only, with the viewer’s client', async () => {
    const r = await loadSevenDayOverview('2026-12')
    const data = 'ok' in r ? r.data : []
    expect(data.map((d) => d.id).sort()).toEqual(['first', 'last', 'old-pending', 'old-returned'])
    expect(data[0]).toMatchObject({ client: 'planet-sports', siteName: 'Store One', guardName: 'Sample, Guard', guardFullName: 'Guard Sample' })
    expect(m.admin).not.toHaveBeenCalled()
  })

  it.each(['seven_day_duties', 'detachments'])('a failed %s read is an error, not smaller counts', async (table) => {
    m.failing.add(table)
    expect(await loadSevenDayOverview('2026-12')).toEqual({ error: expect.stringContaining('7th-day duty totals') })
  })
})

describe('loadSasBySite', () => {
  it('names the SA of a site only an advance request has, and none only where there is none', async () => {
    const overview = await loadSevenDayOverview('2026-12')
    const advance = [{ detachment_id: 's-advance' }, { detachment_id: 's-none' }] as SevenDayAdvance[]
    const r = await loadSasBySite(siteIdsForSas('ok' in overview ? overview.data : [], [], advance))
    const sas = 'ok' in r ? r.data : new Map()
    expect(sasOfSite(sas, 's-advance')).toEqual([{ id: 'sa-2', name: 'Sample SA 2' }])
    expect(sasOfSite(sas, 's-none')).toEqual([NO_SA])
  })

  it('a failed read is an error, not "No SA assigned"', async () => {
    m.failing.add('detachment_supervisors')
    expect(await loadSasBySite(['s1'])).toEqual({ error: expect.stringContaining('SA names') })
  })
})
