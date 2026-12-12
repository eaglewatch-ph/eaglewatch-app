// below-site-minimum: reads only the posted guards of minimum-set detachments, then the id-scoped facts RPC.
// The facts RPC is faked as get_guard_experience_facts_for = the whole-company facts filtered to the ids
// given, which is exactly what the SQL does, so the result must equal the old whole-company path.

import { describe, it, expect, vi } from 'vitest'
import { belowSiteMinimumRule } from '../below-site-minimum'
import type { AnomalyCtx } from '../../types'

type Det = { id: string; name: string; min_years_experience: number }
type Emp = { id: string; full_name: string; employee_type: string; status: string; detachment_id: string | null }
type Fact = { id: string; det: string | null; st: string; ew: number; out: number; hs: string | null; os: string | null; lx: null }

const DETS: Det[] = [
  { id: 'd1', name: 'Site One', min_years_experience: 2 },
  { id: 'd2', name: 'Site Two', min_years_experience: 5 },
]
const EMPS: Emp[] = [
  { id: 'e1', full_name: 'Guard One', employee_type: 'guard', status: 'on_duty', detachment_id: 'd1' }, // 1 yr < 2
  { id: 'e2', full_name: 'Guard Two', employee_type: 'guard', status: 'on_duty', detachment_id: 'd1' }, // 3 yrs ok
  { id: 'e3', full_name: 'Guard Three', employee_type: 'guard', status: 'borrowed', detachment_id: 'd2' }, // 0.5 < 5
  { id: 'e4', full_name: 'Guard Four', employee_type: 'guard', status: 'awol', detachment_id: 'd1' }, // not posted
  { id: 'e5', full_name: 'Guard Five', employee_type: 'guard', status: 'on_duty', detachment_id: 'd9' }, // no minimum
  { id: 'e6', full_name: 'Sup Six', employee_type: 'supervisor', status: 'on_duty', detachment_id: 'd1' }, // not a guard
]
const FACTS: Fact[] = [
  { id: 'e1', det: 'd1', st: 'on_duty', ew: 365, out: 0, hs: null, os: null, lx: null },
  { id: 'e2', det: 'd1', st: 'on_duty', ew: 1095, out: 0, hs: null, os: null, lx: null },
  { id: 'e3', det: 'd2', st: 'borrowed', ew: 180, out: 0, hs: null, os: null, lx: null },
  { id: 'e4', det: 'd1', st: 'awol', ew: 10, out: 0, hs: null, os: null, lx: null },
  { id: 'e5', det: 'd9', st: 'on_duty', ew: 10, out: 0, hs: null, os: null, lx: null },
]

function makeSupabase() {
  const rpc = vi.fn(async (name: string, args?: { p_employee_ids?: string[] | null }) => {
    if (name === 'get_guard_experience_facts') return { data: FACTS, error: null }
    const ids = args?.p_employee_ids
    return { data: ids == null ? FACTS : FACTS.filter((f) => ids.includes(f.id)), error: null }
  })
  const from = vi.fn((table: string) => {
    const filters: ((r: any) => boolean)[] = []
    let notNullCol: string | null = null
    const b: any = {
      select: () => b,
      not: (col: string) => { notNullCol = col; return b },
      eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return b },
      in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return b },
      order: () => b,
      range: (a: number, z: number) => {
        const rows = table === 'employees' ? EMPS : DETS
        const out = rows.filter((r: any) => filters.every((f) => f(r)))
        return Promise.resolve({ data: out.slice(a, z + 1), error: null, status: 200 })
      },
      then: (res: (v: unknown) => unknown) => {
        const rows = (table === 'detachments' ? DETS : EMPS) as any[]
        const out = rows.filter((r) => (notNullCol ? r[notNullCol] != null : true) && filters.every((f) => f(r)))
        return Promise.resolve({ data: out, error: null }).then(res)
      },
    }
    return b
  })
  return { from, rpc }
}

describe('belowSiteMinimumRule', () => {
  it('flags the same guards as the whole-company facts path, via the id-scoped RPC', async () => {
    const supabase = makeSupabase()
    const res = await belowSiteMinimumRule.compute({ supabase } as unknown as AnomalyCtx)

    expect(res.count).toBe(2)
    expect(res.items.map((i) => i.id)).toEqual(['e3', 'e1']) // most-short first
    expect(res.items.map((i) => i.name)).toEqual(['Guard Three', 'Guard One'])
    expect(res.items[1].subText).toContain('Site One')

    // Only the posted guards of the minimum-set detachments were handed to the RPC.
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenCalledWith('get_guard_experience_facts_for', {
      p_employee_ids: expect.arrayContaining(['e1', 'e2', 'e3']),
    })
    const sent = (supabase.rpc.mock.calls[0][1] as { p_employee_ids: string[] }).p_employee_ids
    expect([...sent].sort()).toEqual(['e1', 'e2', 'e3'])
  })

  it('returns ok without calling the RPC when no posted guard sits at a minimum-set site', async () => {
    const supabase = makeSupabase()
    const base = supabase.from
    supabase.from = vi.fn((t: string) => (t === 'employees' ? emptyEmployees() : base(t))) as typeof supabase.from
    const res = await belowSiteMinimumRule.compute({ supabase } as unknown as AnomalyCtx)
    expect(res.count).toBe(0)
    expect(res.unavailable).toBeUndefined()
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('is unavailable when the facts RPC errors', async () => {
    const supabase = makeSupabase()
    supabase.rpc.mockResolvedValue({ data: null, error: { message: 'x' } } as never)
    const res = await belowSiteMinimumRule.compute({ supabase } as unknown as AnomalyCtx)
    expect(res.unavailable).toBe(true)
  })
})

function emptyEmployees() {
  const b: any = { select: () => b, eq: () => b, in: () => b, order: () => b, range: () => Promise.resolve({ data: [], error: null, status: 200 }) }
  return b
}
