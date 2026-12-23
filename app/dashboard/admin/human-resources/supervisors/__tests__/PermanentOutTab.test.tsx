import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failures caught: (1) a failed head count / page read rendered the permanent-out record as empty or short with no warning;
// (2) paging on full_name alone repeats or drops people who share a name across pages (h17); (3) a failed allowance / assignment / status-audit
// read rendered every row with blank Allowance / Position / Date out cells, which reads as "none received"; (4) the permanent-out trigger
// deletes a person's assignments and employees.detachment_id is null, so Last Detachment / Position / Allowance all rendered blank although the
// allowance record, employees.position and the closed employment episode still hold them.
const orders: string[] = []
const orderCalls: { table: string; col: string; ascending?: boolean; nullsFirst?: boolean }[] = []
const state = {
  countError: null as unknown, allowanceError: null as unknown, episodesError: null as unknown,
  emp: {} as Record<string, unknown>, allowance: [] as unknown[], episodes: [] as unknown[],
}
const EMP = { id: 'e1', full_name: 'Synthetic Person', guard_code: 'G-1', status: 'resigned', detachment_id: null, detachments: null, position: null }
const builder = (table: string) => {
  let head = false
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'in', 'range', 'not']) b[m] = (_a?: unknown, opts?: { head?: boolean }) => { if (opts?.head) head = true; return b }
  b.order = (col: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) => {
    orders.push(col)
    orderCalls.push({ table, col, ascending: opts?.ascending, nullsFirst: opts?.nullsFirst })
    return b
  }
  b.then = (resolve: (r: unknown) => unknown) =>
    resolve(
      head ? { count: state.countError ? null : 1, error: state.countError }
      : table === 'employees' ? { data: [{ ...EMP, ...state.emp }], error: null }
      : table === 'detachment_supervisor_allowance' && state.allowanceError ? { data: null, error: state.allowanceError }
      : table === 'detachment_supervisor_allowance' ? { data: state.allowance, error: null }
      : table === 'employee_employment_episodes' && state.episodesError ? { data: null, error: state.episodesError }
      : table === 'employee_employment_episodes' ? { data: state.episodes, error: null }
      : { data: [], error: null },
    )
  return b
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))

import PermanentOutTab from '../PermanentOutTab'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  orders.length = 0
  orderCalls.length = 0
  state.countError = null
  state.allowanceError = null
  state.episodesError = null
  state.emp = {}
  state.allowance = []
  state.episodes = []
})

describe('PermanentOutTab', () => {
  it('a failed head count shows the load-failed panel, not an empty record', async () => {
    state.countError = { code: '57014' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
  })

  it('a failed allowance read shows the load-failed panel, not blank Allowance cells', async () => {
    state.allowanceError = { code: '57014', message: 'timeout' }
    const html = renderToStaticMarkup(await PermanentOutTab({ page: 1 }))
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Synthetic Person')
  })

  it('pages on full_name with a unique id tiebreak', async () => {
    await PermanentOutTab({ page: 1 })
    expect(orders.slice(0, 2)).toEqual(['full_name', 'id'])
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
