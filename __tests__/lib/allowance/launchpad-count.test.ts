import { describe, it, expect } from 'vitest'
import { fakeSupabase } from './fake-supabase'
import { countPendingAllowanceReviewRows } from '@/lib/allowance/launchpad-count'

const TODAY = '2026-10-14'
const SUBS = ['s36', 's37', 's39', 'gamma', 'ub']
const ids = ['omega', ...SUBS, 'solo']
const row = (id: string, det: string, emp: string, over: Record<string, unknown> = {}) =>
  ({ id, detachment_id: det, employee_id: emp, client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
     effective_from: '2026-01-01', effective_to: null, ...over })
const tables = (s36Money: string | null) => ({
  detachments: ids.map((id) => ({ id, name: id, parent_detachment_id: SUBS.includes(id) ? 'omega' : null, status: 'operational', end_date: null, reliever_ratio: null })),
  detachment_supervisors: [
    ...['omega', ...SUBS].map((d) => ({ id: `ds-${d}`, detachment_id: d, employee_id: 'dc', position: 'Detachment Commander', shift: null, employees: { full_name: 'Dee', guard_code: null, status: 'active' } })),
    { id: 'ds-solo', detachment_id: 'solo', employee_id: 'zz', position: 'Supervisor', shift: 'DS', employees: { full_name: 'Zed', guard_code: null, status: 'active' } },
  ],
  idof_entries: [],
  detachment_supervisor_allowance: [
    row('a1', 'omega', 'dc'), row('a2', 'gamma', 'dc'), row('a3', 'ub', 'dc'), row('a4', 's37', 'dc'), row('a5', 's39', 'dc'),
    // s36: yesterday's BLANK range was closed when HR recorded today's amount (the write RPC keeps closed ranges)
    row('a6c', 's36', 'dc', { effective_to: '2026-10-13' }),
    row('a6', 's36', 'dc', { client_subsidized: s36Money, effective_from: '2026-10-14' }),
    row('a7', 'solo', 'zz'),
  ],
})

describe('launchpad "allowances missing" count (R3, E-R5)', () => {
  it('counted-on-main sub rows — INCLUDING a sub\'s closed blank range — and a main funded by money on a sub are not missing; the unpooled solo row is', async () => {
    // blank rows (any range): omega, gamma, ub, s37, s39, s36-closed, solo = 7 -> only solo is really missing
    expect(await countPendingAllowanceReviewRows(fakeSupabase(tables('2700')), TODAY)).toBe(1)
  })
  it('with nothing recorded anywhere in the pool the main stays missing (subs never count)', async () => {
    // blank rows: omega, gamma, ub, s37, s39, s36-closed, s36-open, solo = 8 -> missing: omega + solo
    expect(await countPendingAllowanceReviewRows(fakeSupabase(tables(null)), TODAY)).toBe(2)
  })
  it('a sub supervisor who is NOT on the main (sub-own-scope) keeps a blank row counted as missing', async () => {
    // x1 is a live sub of omega; 'yy' is a Supervisor there only, so the pool never folds that row into the main.
    const t = tables(null)
    t.detachments = [...t.detachments, { id: 'x1', name: 'x1', parent_detachment_id: 'omega', status: 'operational', end_date: null, reliever_ratio: null }]
    t.detachment_supervisors = [...t.detachment_supervisors,
      { id: 'ds-x1', detachment_id: 'x1', employee_id: 'yy', position: 'Supervisor', shift: 'DS', employees: { full_name: 'Yy', guard_code: null, status: 'active' } }]
    t.detachment_supervisor_allowance = [...t.detachment_supervisor_allowance, row('a8', 'x1', 'yy')]
    // 9 blank rows; the same 6 pooled rows as the case above are covered; missing = omega + solo + the sub-own-scope row = 3 (not 2).
    expect(await countPendingAllowanceReviewRows(fakeSupabase(t), TODAY)).toBe(3)
  })
  it('no sub-detachments at all -> the legacy plain count (all 8 blank rows), no pool load', async () => {
    const t = tables(null); t.detachments = t.detachments.map((d) => ({ ...d, parent_detachment_id: null }))
    expect(await countPendingAllowanceReviewRows(fakeSupabase(t), TODAY)).toBe(8)
  })
  it('a count read error throws', async () => {
    await expect(countPendingAllowanceReviewRows(fakeSupabase(tables(null), [], { fail: 'detachment_supervisor_allowance' }), TODAY)).rejects.toBeTruthy()
  })
})
