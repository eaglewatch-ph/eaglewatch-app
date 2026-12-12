// Closed-store revert guard (#1778 A10): the bulk "Select all N matching" resolver filters `det` on the
// gated effective_detachment_id, so a store-less active guard (NULL there) is not resolved under the
// closed store it was reverted away from.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const VIEW = [
  { id: 'g-storeless', status: 'on_duty', employee_type: 'guard', effective_detachment_id: null },
  { id: 'g-onstore', status: 'on_duty', employee_type: 'guard', effective_detachment_id: 'store-open' },
  { id: 'g-other', status: 'on_duty', employee_type: 'guard', effective_detachment_id: 'store-closed' },
]
const eqCalls: Array<[string, unknown]> = []

function makeQuery() {
  let rows = [...VIEW]
  const q: Record<string, unknown> = {}
  q.select = () => q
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
  q.range = () => Promise.resolve({ data: rows.map((r) => ({ id: r.id })), error: null })
  return q
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => { expect(t).toBe('v_employees_with_effective_detachment'); return makeQuery() } }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: {} }))
vi.mock('@/lib/awol/rehire-flag', () => ({ listFlaggedEmployeeIds: async () => new Set<string>() }))
vi.mock('@/lib/medical/expiry-flag', () => ({ listExpiredMedicalIds: async () => new Set<string>() }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => { range: (a: number, b: number) => PromiseLike<{ data: unknown[] }> }) => (await build().range(0, 999)).data,
}))

import { recountEmployeeBulkFilter } from '../bulk-actions'

beforeEach(() => { eqCalls.length = 0 })

describe('employees bulk resolver: store-less active guard', () => {
  it('det=<closed store> resolves only guards whose effective store is that store (the store-less guard is excluded)', async () => {
    const n = await recountEmployeeBulkFilter({ det: 'store-closed' })
    expect(eqCalls).toContainEqual(['effective_detachment_id', 'store-closed'])
    expect(n).toBe(1)
  })

  it('with no det filter the store-less active guard is still bulk-eligible (it is a real, active guard)', async () => {
    expect(await recountEmployeeBulkFilter({})).toBe(3)
  })
})
