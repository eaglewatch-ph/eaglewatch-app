import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as unknown[], copyRows: [] as unknown[], copyThrows: false }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'order']) q[m] = () => q
      if (table === 'document_types') q.then = (resolve: (v: unknown) => void) => resolve({ data: [{ id: 't-nbi', key: 'nbi_clearance' }], error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => h.rows }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, handler: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => handler({ id: 'u-1' }, ...a),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('@/lib/doc201/copy-status', () => ({
  loadCopyStatusForGuards: async () => { if (h.copyThrows) throw new Error('rpc down'); return h.copyRows },
}))

import { exportRenewedRows } from '../renewed-export-actions'

const ev = (id: string, emp: string) => ({
  id, employee_id: emp, document_type_id: 't-nbi', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2028-01-01',
  created_at: '2026-11-02T02:00:00Z', submission_id: null,
  employees: { full_name: id, guard_code: null, status: 'active', detachments: { name: 'Det' } },
})
const copy = (emp: string, over: Record<string, unknown> = {}) => ({
  employee_id: emp, doc_key: 'nbi_clearance', lane: 'current', lane_state: 'active', record_id: `r-${emp}`, soft_state: 'current',
  hard_receipt_id: null, hard_received_on: null, possession: 'with_guard', deadline: 'none', due_date: null, promised_by: null,
  collected_by_name: null, ...over,
})

beforeEach(() => { h.rows = [ev('a', 'emp-a'), ev('b', 'emp-b'), ev('c', 'emp-c')]; h.copyThrows = false })

describe('exportRenewedRows copy columns', () => {
  it('fills Hard copy / Soft copy / Due date from the current-lane projection row, blank when there is no row', async () => {
    h.copyRows = [
      copy('emp-a', { promised_by: '2026-11-01', due_date: '2026-11-01', deadline: 'overdue' }),
      copy('emp-b', { hard_receipt_id: 3, hard_received_on: '2026-11-04', possession: 'with_hr', soft_state: 'old' }),
    ]
    const rows = (await exportRenewedRows(14)) as Array<Record<string, string>>
    expect(rows.map((r) => [r.hard_copy, r.soft_copy, r.due_date])).toEqual([
      ['Past due date (Nov 1)', 'Current scan', '2026-11-01'],
      ['Received Nov 4', 'Old scan', ''],
      ['', '', ''],
    ])
  })

  it('a chip narrows the file to the matching rows only', async () => {
    h.copyRows = [copy('emp-a'), copy('emp-b', { hard_receipt_id: 3, possession: 'with_hr' }), copy('emp-c', { deadline: 'overdue', due_date: '2026-11-01' })]
    const rows = (await exportRenewedRows(14, null, null, 'promise_overdue')) as Array<Record<string, string>>
    expect(rows.map((r) => r.guard)).toEqual(['c'])
  })

  it('a failed projection read blanks the columns, but with a chip it throws instead of exporting an unfiltered file', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.copyThrows = true
    const rows = (await exportRenewedRows(14)) as Array<Record<string, string>>
    expect(rows.every((r) => r.hard_copy === '' && r.soft_copy === '' && r.due_date === '')).toBe(true)
    await expect(exportRenewedRows(14, null, null, 'hard_missing')).rejects.toThrow()
    err.mockRestore()
  })
})
