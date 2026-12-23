import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failures caught: (1) a failed read of the record rendered it as empty or short with no warning;
// (2) paging on full_name alone repeats or drops people who share a name across pages (h17); (3) a failed allowance / assignment / status-audit
// read rendered every row with blank Allowance / Position / Date out cells, which reads as "none received"; (4) the permanent-out trigger
// deletes a person's assignments and employees.detachment_id is null, so Last Detachment / Position / Allowance all rendered blank although the
// allowance record, employees.position and the closed employment episode still hold them.
const orderCalls: { table: string; col: string; ascending?: boolean; nullsFirst?: boolean }[] = []
const state = {
  employeesError: null as unknown, allowanceError: null as unknown, episodesError: null as unknown,
  emp: {} as Record<string, unknown>, emps: null as Record<string, unknown>[] | null,
  allowance: [] as unknown[], episodes: [] as unknown[],
}
const EMP = { id: 'e1', full_name: 'Synthetic Person', guard_code: 'G-1', status: 'resigned', detachment_id: null, detachments: null, position: null }
const builder = (table: string) => {
  let window: [number, number] | null = null
  let ids: string[] | null = null
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'not']) b[m] = () => b
  b.in = (col: string, values: string[]) => { if (col === 'employee_id') ids = values; return b }
  b.range = (from: number, to: number) => { window = [from, to]; return b }
  // Related rows belong to the requested people only, so a chunked read does not see the same fixture row once per chunk.
  const forIds = (rows: unknown[]) => rows.filter((r) => !ids || ids.includes((r as { employee_id: string }).employee_id))
  b.order = (col: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) => {
    orderCalls.push({ table, col, ascending: opts?.ascending, nullsFirst: opts?.nullsFirst })
    return b
  }
  const result = (): { data: unknown[] | null; error: unknown } => {
    if (table === 'employees') {
      if (state.employeesError) return { data: null, error: state.employeesError }
      return { data: state.emps ?? [{ ...EMP, ...state.emp }], error: null }
    }
    if (table === 'detachment_supervisor_allowance') {
      if (state.allowanceError) return { data: null, error: state.allowanceError }
      return { data: forIds(state.allowance), error: null }
    }
    if (table === 'employee_employment_episodes') {
      if (state.episodesError) return { data: null, error: state.episodesError }
      return { data: forIds(state.episodes), error: null }
    }
    return { data: [], error: null }
  }
  b.then = (resolve: (r: unknown) => unknown) => {
    const r = result()
    return resolve(r.data && window ? { ...r, data: r.data.slice(window[0], window[1] + 1) } : r)
  }
  return b
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))

import PermanentOutTab from '../PermanentOutTab'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  orderCalls.length = 0
  state.employeesError = null
  state.emps = null
  state.allowanceError = null
  state.episodesError = null
  state.emp = {}
  state.allowance = []
  state.episodes = []
})

describe('PermanentOutTab', () => {
  it('a failed read of the record shows the load-failed panel, not an empty record', async () => {
    state.employeesError = { code: '57014' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
  })

  it('a failed allowance read shows the load-failed panel, not blank Allowance cells', async () => {
    state.allowanceError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })

  it('people sharing a name neither repeat nor vanish across pages', async () => {
    // 60 people with one name, handed over in reverse id order: only the id tiebreak makes the two pages a partition
    state.emps = Array.from({ length: 60 }, (_, i) => ({ ...EMP, id: `e${i}`, full_name: 'Same Name', guard_code: `G-${String(i).padStart(3, '0')}` })).reverse()
    const codes = async (page: number) => renderToStaticMarkup(await PermanentOutTab({ page })).match(/G-\d{3}/g) ?? []
    const first = await codes(1)
    state.emps = [...state.emps].reverse()
    const second = await codes(2)
    expect(first).toHaveLength(50)
    expect(second).toHaveLength(10)
    expect(new Set([...first, ...second]).size).toBe(60)
  })

  it('with no assignment and no employees.detachment_id, shows the latest allowance record\'s detachment, employees.position and that amount, ahead of a closed episode', async () => {
    state.emp = { position: 'Supervisor II' }
    // ascending by effective_from, as the query orders them: the last row is the latest record
    state.allowance = [
      { employee_id: 'e1', detachment_id: 'd-old', client_subsidized: '1000', agency_subsidized: null, detachments: { name: 'Older Allowance Post' } },
      { employee_id: 'e1', detachment_id: 'd-new', client_subsidized: '2500', agency_subsidized: null, detachments: { name: 'Latest Allowance Post' } },
    ]
    state.episodes = [
      { employee_id: 'e1', detachment_id: 'd-ep', end_date: '2026-01-01', start_date: '2025-01-01', created_at: '2025-01-01T00:00:00Z', exit_reason: 'resigned', detachments: { name: 'Episode Post' } },
    ]
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    // "last row wins" only holds if the read really is ascending: effective_from, then updated_at (nulls first), then the unique id tiebreak
    expect(orderCalls.filter((o) => o.table === 'detachment_supervisor_allowance').map(({ col, ascending, nullsFirst }) => ({ col, ascending, nullsFirst }))).toEqual([
      { col: 'effective_from', ascending: true, nullsFirst: undefined },
      { col: 'updated_at', ascending: true, nullsFirst: true },
      { col: 'id', ascending: true, nullsFirst: undefined },
    ])
    expect(html).toContain('Latest Allowance Post')
    expect(html).toContain('Supervisor II')
    expect(html).toContain('2,500')
    expect(html).not.toContain('Older Allowance Post')
    expect(html).not.toContain('Episode Post')
    expect(html).not.toContain('1,000')
  })

  it('with no assignment and no allowance record, falls back to the last closed episode\'s detachment', async () => {
    state.episodes = [
      { employee_id: 'e1', detachment_id: 'd-ep', end_date: '2026-01-01', start_date: '2025-01-01', created_at: '2025-01-01T00:00:00Z', exit_reason: 'resigned', detachments: { name: 'Episode Post' } },
    ]
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('Episode Post')
  })

  it('a failed employment-episodes read shows the load-failed panel, not a blank Last Detachment', async () => {
    state.episodesError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })
})
