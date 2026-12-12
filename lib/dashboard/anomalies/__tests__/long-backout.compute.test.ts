// long-backout compute(): labels come from a second read of ONLY the flagged episodes' guards.
import { describe, it, expect } from 'vitest'
import { longBackoutRule } from '../rules/long-backout'
import type { AnomalyCtx } from '../types'

type Row = Record<string, unknown>

function makeSupabase(tables: Record<string, Row[]>) {
  const empReads: string[][] = []
  const episodeSelects: string[] = []
  const from = (table: string) => {
    let rows = tables[table] ?? []
    let a = 0
    let z = Infinity
    const b: Record<string, unknown> = {}
    b.select = (c: string) => { if (table === 'employee_employment_episodes') episodeSelects.push(c); return b }
    b.eq = (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return b }
    b.not = () => b
    b.order = () => b
    b.in = (c: string, vs: string[]) => { if (table === 'employees') empReads.push(vs); rows = rows.filter((r) => vs.includes(r[c] as string)); return b }
    b.range = (x: number, y: number) => { a = x; z = y; return b }
    b.then = (res: (v: unknown) => unknown) => res({ data: rows.slice(a, z === Infinity ? undefined : z + 1), error: null, status: 200 })
    return b
  }
  return { supabase: { from }, empReads, episodeSelects }
}

describe('longBackoutRule.compute', () => {
  it('flags only long spans, longest first, labelled from the flagged guards only', async () => {
    const { supabase, empReads, episodeSelects } = makeSupabase({
      employee_employment_episodes: [
        { id: 'ep1', employee_id: 'e1', start_date: '2026-01-01', end_date: '2026-01-08', exit_reason: 'backout', source: 'movement' },
        { id: 'ep2', employee_id: 'e2', start_date: '2026-01-01', end_date: '2026-04-15', exit_reason: 'backout', source: 'movement' },
        { id: 'ep3', employee_id: 'e3', start_date: '2025-01-01', end_date: '2026-01-01', exit_reason: 'backout', source: 'movement' },
        { id: 'ep4', employee_id: null, start_date: '2025-06-01', end_date: '2026-01-01', exit_reason: 'backout', source: 'movement' },
      ],
      employees: [
        { id: 'e1', full_name: 'Short Span', guard_code: 'G1', status: 'backout' },
        { id: 'e2', full_name: 'Mid Span', guard_code: 'G2', status: 'resigned' },
        { id: 'e3', full_name: 'Long Span', guard_code: null, status: null },
      ],
    })
    const res = await longBackoutRule.compute({ supabase } as unknown as AnomalyCtx)

    expect(res.items.map((i) => i.id)).toEqual(['ep3', 'ep4', 'ep2'])
    expect(res.items.map((i) => i.name)).toEqual(['Long Span', '(no name)', 'Mid Span'])
    expect(res.items[2].subText).toContain('G2 · ')
    expect(res.items[0].href).toBe('/dashboard/admin/human-resources/employees/e3')
    expect(res.items[1].href).toBe('/dashboard/admin/human-resources/employees')
    expect(empReads.flat().sort()).toEqual(['e2', 'e3'])
    expect(episodeSelects[0]).not.toContain('employees')
  })
})
