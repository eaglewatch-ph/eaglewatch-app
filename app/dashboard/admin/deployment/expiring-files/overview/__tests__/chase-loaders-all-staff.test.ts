import { beforeEach, describe, expect, it, vi } from 'vitest'

// The chase loaders feed EVERY chase surface (detachment page, both chase-list PDFs, the bulk print pack, the Excel, the Overview drill-down).
// The site supervisor / a Security Assistant / head-office staff sit in `employees` too and ARE chased on the list (owner decision: the
// guards-only drop was rejected). These tests pin that they stay.
const h = vi.hoisted(() => {
  const empRows = [
    { id: 'g1', full_name: 'Guard One', guard_code: '1001', position: 'Security Guard', status: 'on_duty', employee_type: 'guard', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'sm', full_name: 'Safety Marshal', guard_code: '1002', position: 'Safety Marshal', status: 'on_duty', employee_type: 'guard', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'sup', full_name: 'Site Supervisor', guard_code: '1003', position: 'Supervisor', status: 'on_duty', employee_type: 'supervisor', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'sa', full_name: 'Sec Assistant', guard_code: '1004', position: 'Security Assistant', status: 'on_duty', employee_type: 'sa', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'off', full_name: 'Office Person', guard_code: '1005', position: 'Administrator', status: 'on_duty', employee_type: 'office', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
  ]
  const selects: string[] = []
  return { empRows, selects, fetchAllRows: vi.fn() }
})

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({
      select: (cols: string) => {
        h.selects.push(`${table}:${cols}`)
        const q: any = { table, eq: () => q, not: () => q, in: () => q, order: () => q, limit: async () => ({ data: h.empRows, error: null }) }
        return q
      },
    }),
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: h.fetchAllRows }))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: async () => new Map(),
  getDoc201EventTypeMap: async () => new Map(),
  getDoc201Records: async () => [],
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))

import { loadAllDetachmentDocRows, loadDetachmentDocRows } from '../queries'

beforeEach(() => {
  h.selects.length = 0
  h.fetchAllRows.mockReset()
})

describe('chase loaders keep supervisor / SA / office staff on the list', () => {
  it('loadDetachmentDocRows lists the supervisor, SA and office rows alongside the guards', async () => {
    const { rows } = await loadDetachmentDocRows('d1', '2026-11-09')
    expect(rows.map((r) => r.guard.id).sort()).toEqual(['g1', 'off', 'sa', 'sm', 'sup'])
  })

  it('loadAllDetachmentDocRows (bulk pack) keeps them too', async () => {
    h.fetchAllRows.mockImplementation(async (build: () => { table: string }) => (build().table === 'employees' ? h.empRows : []))
    const groups = await loadAllDetachmentDocRows('2026-11-09')
    const ids = groups.flatMap((g) => g.rows.map((r) => r.guard.id)).sort()
    expect(ids).toEqual(['g1', 'off', 'sa', 'sm', 'sup'])
  })
})
