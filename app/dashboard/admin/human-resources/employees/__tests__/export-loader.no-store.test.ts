// Closed-store revert guard (#1778 A10): a confirmed revert can leave an ACTIVE guard with no store.
// v_employees_with_effective_detachment gates the "last closed episode" fallback to terminal employees
// (pgTAP: v_employees_effective_detachment_gate), so such a guard arrives here with effective_detachment_*
// NULL. The CSV must render it as no store, and `det` must filter on the gated column so the guard is not
// listed under the closed store.
import { describe, it, expect, vi, beforeEach } from 'vitest'

type ViewRow = {
  id: string; guard_code: string; full_name: string; status: string; employee_type: string
  start_date: string | null; end_date: string | null; previous_guard_codes: string[]
  effective_detachment_id: string | null; effective_detachment_name: string | null
  experience_ew_days: number | null; experience_outside_days: number | null; experience_has_usable_start: boolean | null
}
const base: Omit<ViewRow, 'id' | 'guard_code' | 'full_name' | 'status' | 'effective_detachment_id' | 'effective_detachment_name'> = {
  employee_type: 'guard', start_date: null, end_date: null, previous_guard_codes: [],
  experience_ew_days: null, experience_outside_days: null, experience_has_usable_start: null,
}
// What the GATED view returns: the active guard has NULL effective store; the resigned one keeps its last store.
const VIEW: ViewRow[] = [
  { ...base, id: 'g-storeless', guard_code: '0001', full_name: 'Active, Storeless', status: 'on_duty', effective_detachment_id: null, effective_detachment_name: null },
  { ...base, id: 'g-onstore', guard_code: '0002', full_name: 'Active, Onstore', status: 'on_duty', effective_detachment_id: 'store-open', effective_detachment_name: 'Open Store' },
  { ...base, id: 'g-resigned', guard_code: '0003', full_name: 'Gone, Resigned', status: 'resigned', effective_detachment_id: 'store-closed', effective_detachment_name: 'Closed Store' },
]

const eqCalls: Array<[string, unknown]> = []
let selectList = ''

function makeQuery() {
  let rows = [...VIEW]
  const q: Record<string, unknown> = {}
  q.select = (cols: string) => { selectList = cols; return q }
  q.order = () => q
  q.neq = () => q
  q.not = () => q
  q.or = () => q
  q.in = () => q
  q.eq = (col: string, v: unknown) => {
    eqCalls.push([col, v])
    rows = rows.filter((r) => (r as unknown as Record<string, unknown>)[col] === v)
    return q
  }
  q.range = () => Promise.resolve({ data: rows, error: null })
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => { expect(t).toBe('v_employees_with_effective_detachment'); return makeQuery() } }),
}))
vi.mock('@/lib/awol/rehire-flag', () => ({ listFlaggedEmployeeIds: async () => new Set<string>(), isRehireContext: () => false }))
vi.mock('@/lib/medical/expiry-flag', () => ({ listExpiredMedicalIds: async () => new Set<string>() }))
// One page then done: the fake ignores the range window, so return the rows once.
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => { range: (a: number, b: number) => PromiseLike<{ data: unknown[] }> }) => (await build().range(0, 999)).data,
}))

import { loadAllForExport } from '../export-loader'

beforeEach(() => { eqCalls.length = 0; selectList = '' })

describe('employees CSV export: store-less active guard', () => {
  it('renders an active guard with no store as an empty Detachment, and keeps a resigned guard\'s last store', async () => {
    const rows = await loadAllForExport({ searchParams: {} })
    const by = Object.fromEntries(rows.map((r) => [r.guard_code, r.detachment]))
    expect(by['0001']).toBe('')
    expect(by['0002']).toBe('Open Store')
    expect(by['0003']).toBe('Closed Store')
  })

  it('reads the gated effective columns, never the raw detachment_id', async () => {
    await loadAllForExport({ searchParams: {} })
    expect(selectList).toContain('effective_detachment_name')
    expect(selectList).not.toMatch(/(^|[ ,])detachment_id/)
  })

  it('the det filter keys on effective_detachment_id, so the store-less guard is not listed under the closed store', async () => {
    const rows = await loadAllForExport({ searchParams: { det: 'store-closed' } })
    expect(eqCalls).toContainEqual(['effective_detachment_id', 'store-closed'])
    expect(rows.map((r) => r.guard_code)).toEqual(['0003'])
    expect(rows.map((r) => r.guard_code)).not.toContain('0001')
  })
})
