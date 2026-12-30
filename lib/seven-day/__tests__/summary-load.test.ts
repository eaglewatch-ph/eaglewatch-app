// The monthly summary's reader. Failures caught: a failed or unreadable reason / SA / site read shown as a smaller count or "No reason yet";
// a read that bypasses RLS (admin client), counts void days, mixes the two clients or spills into the next month; a closed site read as open.
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Answer = { data: unknown[] | null; error: { message: string } | null }

const m = vi.hoisted(() => ({
  answers: {} as Record<string, Answer>,
  calls: [] as { table: string; method: string; args: unknown[] }[],
  /** The duty read of the month starting on this date fails. */
  failFrom: null as string | null,
  admin: vi.fn(() => { throw new Error('the service-role client must not be used') }),
}))

function builder(table: string) {
  const chain: Record<string, unknown> = {}
  let from: unknown = null
  for (const method of ['select', 'eq', 'neq', 'gte', 'lt', 'in', 'order']) {
    chain[method] = (...args: unknown[]) => { m.calls.push({ table, method, args }); if (method === 'gte') from = args[1]; return chain }
  }
  const answer = () => ({ ...(m.failFrom !== null && from === m.failFrom ? { data: null, error: { message: 'boom' } } : m.answers[table]), status: 200 })
  chain.range = async () => answer()
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(answer()).then(resolve, reject)
  return chain
}

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: builder }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: m.admin }))
vi.mock('../load', () => ({ loadSevenDayStatus: async () => ({ ok: true, data: { active: true, floor: '2026-12-03', paused: false } }) }))

import { summarizeSevenDay } from '../summary'
import { loadSevenDaySummary } from '../summary-load'
import { loadSevenDaySummaryMonth } from '../summary-month'

const dutyRow = (over: Record<string, unknown> = {}) => ({
  id: 'd1', guard_id: 'g1', work_date: '2027-01-10', detachment_id: 's1', streak_start: '2027-01-04', status: 'for_approval', current_submission_id: 'sub1',
  employees: { full_name: 'Guard Sample', last_name: 'Sample', first_name: 'Guard', guard_code: 'G-0001' }, seven_day_submissions: { reason_preset: 'emergency' }, ...over,
})

beforeEach(() => {
  m.calls.length = 0
  m.failFrom = null
  m.admin.mockClear()
  m.answers = {
    seven_day_duties: { data: [dutyRow()], error: null },
    detachments: { data: [{ id: 's1', name: 'Store One', status: 'operational' }], error: null },
    detachment_supervisors: { data: [{ id: 'r1', detachment_id: 's1', employee_id: 'sa1', employees: { full_name: 'Sample SA' } }], error: null },
  }
})

describe('loadSevenDaySummary', () => {
  it('reads one client’s non-void days of the month with the viewer’s client, and attaches site, SA and reason', async () => {
    const r = await loadSevenDaySummary('mcdonalds', '2026-12')
    expect('ok' in r && r.data).toEqual([expect.objectContaining({
      guardName: 'Sample, Guard', reason: 'emergency', sites: [{ id: 's1', name: 'Store One', open: true }], sas: [{ id: 'sa1', name: 'Sample SA' }],
    })])
    expect(m.admin).not.toHaveBeenCalled()
    const duties = m.calls.filter((c) => c.table === 'seven_day_duties').map((c) => [c.method, ...c.args])
    expect(duties).toEqual(expect.arrayContaining([
      ['eq', 'client_kind', 'mcdonalds'], ['neq', 'status', 'void'], ['gte', 'work_date', '2026-12-01'], ['lt', 'work_date', '2027-01-01'],
    ]))
    expect(m.calls).toContainEqual({ table: 'detachment_supervisors', method: 'eq', args: ['position', 'Security Assistant'] })
  })

  it('marks a terminated site as not open in the sites short of relievers', async () => {
    const short = (id: string, detachment_id: string) =>
      dutyRow({ id, guard_id: id, detachment_id, current_submission_id: `sub-${id}`, seven_day_submissions: { reason_preset: 'no_reliever' } })
    m.answers.seven_day_duties = { data: [short('d1', 's1'), short('d2', 's1'), short('d3', 's2'), short('d4', 's2')], error: null }
    m.answers.detachments = { data: [{ id: 's1', name: 'Store One', status: 'operational' }, { id: 's2', name: 'Store Two', status: 'terminated' }], error: null }
    const r = await loadSevenDaySummary('mcdonalds', '2027-01')
    expect(summarizeSevenDay('ok' in r ? r.data : []).relievers.map((s) => [s.key, s.open])).toEqual([['s1', true], ['s2', false]])
    expect(m.calls).toContainEqual({ table: 'detachments', method: 'select', args: ['id, name, status'] })
  })

  it.each(['seven_day_duties', 'detachments', 'detachment_supervisors'])('a failed %s read is an error, not a smaller count', async (table) => {
    m.answers[table] = { data: null, error: { message: 'boom' } }
    expect(await loadSevenDaySummary('mcdonalds', '2027-01')).toEqual({ error: expect.stringContaining('7th-day duty summary') })
  })

  it('a justification that cannot be read is an error, not "No reason yet"', async () => {
    m.answers.seven_day_duties = { data: [dutyRow({ seven_day_submissions: null })], error: null }
    expect(await loadSevenDaySummary('mcdonalds', '2027-01')).toHaveProperty('error')
  })
})

// Failures caught: the month before the feature's floor read and shown as a real zero; a failed read of the month before shown as zero cases.
describe('loadSevenDaySummaryMonth', () => {
  const monthsRead = () => m.calls.filter((c) => c.table === 'seven_day_duties' && c.method === 'gte').map((c) => c.args[1])

  it('reads the month before only when it is offered', async () => {
    const first = await loadSevenDaySummaryMonth('mcdonalds', '2026-12', '2027-02-15')
    expect(first.previous).toEqual({ state: 'none' })
    expect(monthsRead()).toEqual(['2026-12-01'])
    m.calls.length = 0
    const next = await loadSevenDaySummaryMonth('mcdonalds', '2027-01', '2027-02-15')
    expect(next.previous).toMatchObject({ state: 'loaded', month: '2026-12' })
    expect(monthsRead().sort()).toEqual(['2026-12-01', '2027-01-01'])
  })

  it('a failed read of the month before is "failed", and the month itself is still there', async () => {
    m.failFrom = '2026-12-01'
    const read = await loadSevenDaySummaryMonth('mcdonalds', '2027-01', '2027-02-15')
    expect(read.previous).toEqual({ state: 'failed', month: '2026-12' })
    expect(read.summary).toHaveProperty('ok', true)
  })
})
