import { describe, it, expect } from 'vitest'
import { activeGuardsNoStoreRule } from '../active-guards-no-store'
import { ANOMALY_RULES } from '../../registry'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES, EMPLOYEE_IN_PROCESS_STATUSES } from '@/lib/employee-statuses'

type Row = { id: string; full_name: string; guard_code: string | null; status: string; employee_type: string; detachment_id: string | null }

/** A tiny in-memory `employees` table that really applies eq / is / in and honours .range() like PostgREST (a page of at most
 *  `maxRows` rows), so the test exercises the criteria AND the paging. */
function fakeSupabase(rows: Row[] | 'throw', maxRows = 1000) {
  let selected = ''
  const orders: string[] = []
  const ranges: Array<[number, number]> = []
  let data = rows === 'throw' ? [] : [...rows]
  const q: Record<string, unknown> = {}
  q.select = (cols: string) => { selected = cols; return q }
  q.eq = (c: keyof Row, v: unknown) => { data = data.filter((r) => r[c] === v); return q }
  q.is = (c: keyof Row, v: unknown) => { data = data.filter((r) => r[c] === v); return q }
  q.in = (c: keyof Row, vs: unknown[]) => { data = data.filter((r) => vs.includes(r[c])); return q }
  q.order = (c: string) => { orders.push(c); return q }
  q.range = (from: number, to: number) => {
    ranges.push([from, to])
    return Promise.resolve(rows === 'throw'
      ? { data: null, error: { message: 'boom' }, status: 400 }
      : { data: data.slice(from, Math.min(to + 1, from + maxRows)), error: null, status: 200 })
  }
  return { supabase: { from: (t: string) => { expect(t).toBe('employees'); return q } } as never, selected: () => selected, orders, ranges }
}
const ctx = (supabase: never) => ({ supabase, today: '2026-11-11' })
const row = (over: Partial<Row>): Row => ({
  id: 'e1', full_name: 'Dela Cruz, Juan', guard_code: '0001', status: 'on_duty', employee_type: 'guard', detachment_id: null, ...over,
})

describe('activeGuardsNoStoreRule', () => {
  it('has the agreed key, label, classification and is registered', () => {
    expect([activeGuardsNoStoreRule.key, activeGuardsNoStoreRule.label, activeGuardsNoStoreRule.classification])
      .toEqual(['active-guards-no-store', 'Active guards with no store', 'operations'])
    expect(ANOMALY_RULES).toContain(activeGuardsNoStoreRule)
  })

  it('counts only active store-less guards (not terminal, not in-process, not on a store, not non-guards)', async () => {
    const { supabase } = fakeSupabase([
      row({ id: 'a-onduty' }),
      row({ id: 'a-leave', status: 'on_vacation_leave' }),
      row({ id: 'a-ao', status: 'issued_assignment_order' }),
      row({ id: 'x-resigned', status: 'resigned' }),
      row({ id: 'x-dismissed', status: 'dismissed' }),
      row({ id: 'x-awol-perm', status: 'awol_permanent' }),
      row({ id: 'x-bench-new', status: 'new_guard' }),
      row({ id: 'x-bench-ojt', status: 'for_ojt' }),
      row({ id: 'x-on-a-store', detachment_id: 'store-1' }),
      row({ id: 'x-supervisor', employee_type: 'supervisor' }),
      row({ id: 'x-sa', employee_type: 'sa' }),
    ])
    const res = await activeGuardsNoStoreRule.compute(ctx(supabase))
    expect(res.items.map((i) => i.id).sort()).toEqual(['a-ao', 'a-leave', 'a-onduty'])
    expect(res.count).toBe(3)
    expect(res.severity).toBe('warn')
    expect(res.drillHref).toBe('/dashboard/admin/anomalies/active-guards-no-store')
    expect(res.items[0]).toMatchObject({ href: expect.stringMatching(/^\/dashboard\/admin\/human-resources\/employees\/.+\/edit$/), severity: 'warn' })
  })

  it('the active set contains no in-process status (a store-less bench guard is legal)', () => {
    for (const s of EMPLOYEE_IN_PROCESS_STATUSES) expect(EMPLOYEE_ACTIVE_WORKFORCE_STATUSES).not.toContain(s)
  })

  it('reads a literal column list (employee column guard)', async () => {
    const f = fakeSupabase([])
    await activeGuardsNoStoreRule.compute(ctx(f.supabase))
    expect(f.selected()).toBe('id, full_name, guard_code, status')
  })

  it('R1-B4: pages past 1,000 guards with a unique order (full_name, then id); nobody is dropped or counted twice', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => row({ id: `g-${String(i).padStart(4, '0')}`, full_name: 'Same, Name' }))
    const f = fakeSupabase(many)
    const res = await activeGuardsNoStoreRule.compute(ctx(f.supabase))
    expect(res.count).toBe(1001)
    expect(new Set(res.items.map((i) => i.id)).size).toBe(1001)
    expect(f.ranges).toEqual([[0, 999], [1000, 1999]])   // a second page was requested, not a .limit(1000)
    expect(f.orders).toEqual(['full_name', 'id', 'full_name', 'id']) // every page: the caller's sort, then the unique tiebreak
  })

  it('none found is ok with no subtitle', async () => {
    const { supabase } = fakeSupabase([row({ detachment_id: 'store-1' })])
    const res = await activeGuardsNoStoreRule.compute(ctx(supabase))
    expect(res).toMatchObject({ count: 0, severity: 'ok', items: [] })
    expect(res.subtitle).toBeUndefined()
    expect(res.unavailable).toBeUndefined()
  })

  it('a read error gives unavailable (never a false all-clear)', async () => {
    const { supabase } = fakeSupabase('throw')
    const res = await activeGuardsNoStoreRule.compute(ctx(supabase))
    expect(res).toMatchObject({ unavailable: true, count: 0, severity: 'ok', items: [] })
  })
})
